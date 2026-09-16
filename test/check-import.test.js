import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkImport } from '../src/check-import.js';

const example = JSON.parse(await readFile(new URL('../examples/canary.json', import.meta.url), 'utf8'));
const get = (workflow, name) => workflow.nodes.find(n => n.name === name);

test('editor labels, layout and omitted default parameters survive an import comparison', () => {
  const saved = structuredClone(example);
  delete get(saved, 'Check credentials').parameters.rule.interval[0].hoursInterval;
  const columns = get(saved, 'Open state table').parameters.columns.column;
  for (const column of columns) if (column.type === 'string') delete column.type;
  const probe = get(saved, 'Probe 1');
  probe.credentials.gmailOAuth2.name = 'Canonical name from the target instance';
  probe.position = [300, 200];
  for (const n of saved.nodes.filter(n => n.parameters.dataTableId)) {
    delete n.parameters.resource;
    delete n.parameters.returnAll;
    for (const filter of n.parameters.filters.conditions) delete filter.condition;
  }
  saved.connections['Send Telegram 1'].main.pop();
  assert.deepEqual(checkImport(example, [saved]), []);
});

test('flags a silent Telegram rebind and missing retention controls without printing the exported payload', () => {
  const saved = structuredClone(example);
  saved.settings = { executionOrder: 'v1' };
  get(saved, 'Send Telegram 1').credentials.telegramApi = { id: 'unrelated', name: 'private marker' };
  get(saved, 'Probe 1').credentials = {};
  const findings = checkImport(example, saved);
  assert.equal(findings.filter(s => s.includes('Do not save')).length, 4);
  assert.ok(findings.some(s => s.includes('Send Telegram 1') && s.includes('fake-telegram')));
  assert.ok(findings.some(s => s.includes('Probe 1') && s.includes('fake-gmail')));
  assert.doesNotMatch(findings.join(' '), /unrelated|private marker/);
});

test('flags changed recipient, table, schedule, routes, code or pinned data', () => {
  const saved = structuredClone(example);
  get(saved, 'Check credentials').parameters.rule.interval[0].hoursInterval = 12;
  get(saved, 'Read prior state 1').parameters.dataTableId.value = 'other-table';
  get(saved, 'Send Telegram 1').parameters.chatId = 'other-chat';
  get(saved, 'Normalize 1').parameters.jsCode = 'return [];';
  get(saved, 'Probe 1').disabled = true;
  saved.connections['Probe 1'].main[1] = [];
  saved.pinData = { 'Probe 1': [{ json: { data: 'private marker' } }] };
  const findings = checkImport(example, saved).join('\n');
  for (const fragment of ['Check credentials', 'Read prior state 1', 'Send Telegram 1', 'Normalize 1', 'Probe 1', 'connections', 'pinned']) {
    assert.ok(findings.includes(fragment), fragment);
  }
  assert.doesNotMatch(findings, /other-chat|private marker/);
});
