import { randomUUID } from 'node:crypto';
import { renewalCredential } from './renewal.mjs';

export const mockUrl = 'http://127.0.0.1:18640';
export const smtpPort = 18641;
export const workflowId = 'OfflineCanarySmoke';
export const tokenMarker = 'synthetic-oauth-access-marker';
export const bodyMarker = 'synthetic-provider-body-marker';
export const botMarker = 'synthetic-telegram-token-marker';

export const credentials = [
  renewalCredential(mockUrl),
  { id: 'fake-smoke-slack', name: 'Mailbox <QA> & sales', type: 'slackOAuth2Api', data: {
    clientId: 'fake-client', clientSecret: 'invented-secret', authUrl: mockUrl + '/authorize',
    accessTokenUrl: mockUrl + '/token', oauthTokenData: { access_token: tokenMarker, token_type: 'Bearer' },
  } },
  { id: 'fake-smoke-telegram', name: 'Canary Telegram', type: 'telegramApi',
    data: { accessToken: botMarker, baseUrl: mockUrl } },
  { id: 'fake-smoke-smtp', name: 'Canary SMTP', type: 'smtp',
    data: { host: '127.0.0.1', port: smtpPort, secure: false, disableStartTls: true } },
];

function node(name, type, typeVersion, parameters) {
  return { name, type: 'n8n-nodes-base.' + type, typeVersion, parameters, id: randomUUID(), position: [0, 0] };
}

function hook(path, responseData) {
  return {
    ...node(path, 'webhook', 2, { path, httpMethod: 'POST', responseMode: 'lastNode', responseData, options: {} }),
    webhookId: randomUUID(),
  };
}

function connect(to) {
  return { main: [[{ node: to.name, type: 'main', index: 0 }]] };
}

// The clock establishes the baseline. A second trigger supplies the remaining
// observations without waiting another hour. Both use the same generated graph.
export function buildFixture(workflow) {
  const clock = workflow.nodes.find(n => n.type.endsWith('.scheduleTrigger'));
  const setup = workflow.nodes.find(n => n.id === 'canary-state-table');
  if (setup?.parameters.operation !== 'create') throw new Error('Expected the generated default state table setup.');
  const readState = workflow.nodes.find(n => n.type.endsWith('.dataTable') && n.parameters.operation === 'get');
  for (const n of workflow.nodes) {
    if (n.type.endsWith('.httpRequest')) n.parameters.url = mockUrl + '/api/auth.test';
  }
  const trigger = hook('advance', 'noData');
  workflow.id = workflowId;
  workflow.settings.timezone = 'UTC';
  workflow.nodes.push(trigger);
  workflow.connections[trigger.name] = structuredClone(workflow.connections[clock.name]);

  const inspect = hook('inspect-state', 'allEntries');
  const inspectSetup = { ...structuredClone(setup), id: randomUUID() };
  const read = node('Read state rows', 'dataTable', 1.1, {
    resource: 'row', operation: 'get', dataTableId: structuredClone(readState.parameters.dataTableId), returnAll: true,
  });
  const attachTableId = node('Include table ID in audit', 'code', 2, {
    jsCode: 'const tableId = $(' + JSON.stringify(setup.name) + ').first().json.id;\n' +
      'return $input.all().map(({json}) => ({json: { ...json, tableId }}));',
  });
  return [workflow, {
    id: 'OfflineCanaryAudit', name: 'Inspect synthetic rows', active: false, settings: workflow.settings,
    nodes: [inspect, inspectSetup, read, attachTableId], connections: {
      [inspect.name]: connect(inspectSetup), [inspectSetup.name]: connect(read), [read.name]: connect(attachTableId),
    },
  }];
}
