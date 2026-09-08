import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { generateCanary } from '../src/generate.js';
import { extractCredentials, readFolderWorkflows } from '../src/inputs.js';
import { fileURLToPath } from 'node:url';

const json = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const template = await json('../templates/probe.n8n.json');
const probes = await json('../config/probes.json');
const fixtures = await readFolderWorkflows(fileURLToPath(new URL('../fixtures/workflows/', import.meta.url)));
const options = { credentials: extractCredentials(fixtures), probes, template };

test('the checked-in canary and report reproduce the fixture run', async () => {
  const { workflow, report } = generateCanary({
    ...options, baseUrl: 'https://n8n.example.test',
    telegramCredentialId: 'fake-telegram', telegramChatId: '-1000000000000',
  });
  assert.deepEqual(workflow, await json('../examples/canary.json'));
  assert.deepEqual(report, await json('../examples/report.json'));
  assert.equal(report.monitored.length, 4);
  assert.deepEqual(report.notMonitored.map(credential => credential.type), ['googleSheetsOAuth2Api']);
});

test('automatic and existing-table workflows route every probe through the selected storage', () => {
  const auto = generateCanary(options).workflow;
  const setup = auto.nodes.find(n => n.parameters.operation === 'create');
  assert.equal(setup.parameters.options.createIfNotExists, true);
  assert.equal(setup.parameters.columns.column.length, 9);
  assert.equal(auto.connections['Check credentials'].main[0][0].node, setup.name);
  assert.equal(auto.connections[setup.name].main[0].length, 4);
  for (const node of auto.nodes.filter(n => n.parameters.dataTableId)) {
    assert.equal(node.parameters.dataTableId.value, '={{ $("Open state table").first().json.id }}');
  }
  const explicit = generateCanary({ ...options, tableId: 'fake-existing' }).workflow;
  assert.equal(explicit.nodes.some(n => n.parameters.operation === 'create'), false);
  assert.equal(explicit.connections['Check credentials'].main[0].length, 4);
  assert.ok(explicit.nodes.filter(n => n.parameters.dataTableId).every(n => n.parameters.dataTableId.value === 'fake-existing'));
  assert.equal(generateCanary({ ...options, credentials: [] }).workflow.nodes.length, 1);
});

test('both outputs of each credential-bound probe reach its own classifier', () => {
  const { workflow } = generateCanary(options);
  const requests = workflow.nodes.filter(node => node.type.endsWith('.httpRequest'));
  assert.equal(requests.length, 4);
  assert.equal(workflow.active, false);
  assert.equal(workflow.settings.saveDataErrorExecution, 'none');
  assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
  assert.equal(workflow.settings.saveExecutionProgress, false);
  assert.equal(workflow.settings.saveManualExecutions, false);
  const source = template.nodes.find(node => node.type.endsWith('.httpRequest'));
  for (const request of requests) {
    assert.equal(request.typeVersion, source.typeVersion);
    assert.deepEqual(request.parameters.options, source.parameters.options);
    assert.deepEqual(Object.keys(request.credentials), [request.parameters.nodeCredentialType]);
    assert.equal(request.credentials[request.parameters.nodeCredentialType].name, '');
    const [success, failure] = workflow.connections[request.name].main;
    assert.deepEqual(success, failure);
    assert.equal(request.onError, 'continueErrorOutput');
    assert.equal(request.retryOnFail, false);
    assert.equal(workflow.nodes.find(node => node.name === success[0].node).type, 'n8n-nodes-base.code');
  }
});

test('unbound references appear in the inventory and never produce a request', () => {
  const credentials = [
    { type: 'gmailOAuth2', id: null, name: 'Legacy Gmail' },
    { type: 'gmailOAuth2', id: 'fake-gmail', name: 'Legacy Gmail' },
  ];
  const { workflow, report } = generateCanary({ ...options, credentials });
  assert.deepEqual(report.monitored, [credentials[1]]);
  assert.equal(report.notMonitored[0].id, null);
  assert.match(report.notMonitored[0].reason, /[Rr]ebind/);
  assert.equal(workflow.nodes.filter(node => node.type.endsWith('.httpRequest')).length, 1);
});

test('user-controlled names remain literal data in the embedded classifier', () => {
  const name = 'Inbox\n${globalThis.injected = true} "}}"; //';
  const { workflow } = generateCanary({
    ...options, credentials: [{ id: 'fake-literal', name, type: 'slackOAuth2Api' }],
  });
  const code = workflow.nodes.find(node => node.name === 'Normalize 1').parameters.jsCode;
  const context = { $input: { first: () => ({ json: {
    statusCode: 200, body: { ok: false, error: 'invalid_auth', payload: 'private marker' },
  } }) } };
  const [item] = runInNewContext('(function () {' + code + '})()', context);
  assert.equal(context.injected, undefined);
  assert.equal(item.json.name, name);
  assert.equal(item.json.status, 'auth_error');
  assert.doesNotMatch(JSON.stringify(item), /private marker/);
});

test('rejects incompatible templates, unsafe settings, and incomplete alert configuration', () => {
  const incompatible = structuredClone(template);
  incompatible.nodes.find(node => node.type.endsWith('.httpRequest')).parameters.options.timeout = 0;
  for (const change of [
    { template: incompatible }, { telegramChatId: 'fake-chat' }, { smtpCredentialId: 'fake-smtp' },
    { tableId: '={{ $json.untrusted }}' }, { intervalHours: 0 },
    { probes: { gmailOAuth2: { method: 'DELETE', url: 'https://example.test/' } } },
    { probes: { gmailOAuth2: { method: 'GET', url: 'https://user:pass@example.test/' } } },
    { probes: { slackOAuth2Api: { ...probes.slackOAuth2Api, bodyRule: { field: 'ok' } } } },
  ]) assert.throws(() => generateCanary({ ...options, ...change }));
});
