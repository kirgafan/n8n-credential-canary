import { isDeepStrictEqual as equal } from 'node:util';
import { WORKFLOW_MARKER } from './inputs.js';
import { automaticTableId } from './state.js';

const placeholder = 'SELECT_CANARY_STATE_TABLE';
const history = [
  ['saveDataSuccessExecution', 'Save successful production executions', 'none'],
  ['saveDataErrorExecution', 'Save failed production executions', 'none'],
  ['saveManualExecutions', 'Save manual executions', false],
  ['saveExecutionProgress', 'Save execution progress', false],
];

function oneWorkflow(value) {
  const workflow = Array.isArray(value) && value.length === 1 ? value[0] : value;
  if (!Array.isArray(workflow?.nodes) || !workflow.connections || typeof workflow.connections !== 'object' ||
      workflow.nodes.some(n => typeof n?.name !== 'string' || typeof n.type !== 'string')) {
    throw new Error('Each file must be an export of one workflow.');
  }
  return workflow;
}

// The editor omits default parameters and sometimes adds empty option collections.
function parameters(node) {
  const p = structuredClone(node.parameters ?? {});
  switch (node.type) {
    case 'n8n-nodes-base.scheduleTrigger':
      for (const interval of p.rule?.interval ?? []) if (interval.field === 'hours') interval.hoursInterval ??= 1;
      break;
    case 'n8n-nodes-base.httpRequest':
      p.method ??= 'GET';
      break;
    case 'n8n-nodes-base.dataTable':
      p.resource ??= 'row';
      p.options ??= {};
      if (p.operation === 'get') p.returnAll ??= false;
      if (p.resource === 'table' && p.operation === 'create') {
        for (const column of p.columns?.column ?? []) column.type ??= 'string';
      }
      for (const filter of p.filters?.conditions ?? []) filter.condition ??= 'eq';
      // Table IDs are checked separately. A table chosen from the list also carries a UI label.
      delete p.dataTableId;
      if (p.columns) delete p.columns.schema;
      break;
    case 'n8n-nodes-base.telegram':
      p.resource ??= 'message';
      p.operation ??= 'sendMessage';
      break;
    case 'n8n-nodes-base.emailSend':
      p.resource ??= 'email';
      p.operation ??= 'send';
      break;
  }
  return p;
}

function edges(workflow) {
  const result = [];
  for (const [from, groups] of Object.entries(workflow.connections)) {
    for (const [kind, outputs] of Object.entries(groups)) {
      outputs.forEach((links, output) => {
        for (const { node, type, index } of links ?? []) result.push(JSON.stringify([from, kind, output, node, type, index]));
      });
    }
  }
  return result.sort();
}

export function checkImport(expectedExport, savedExport) {
  const expected = oneWorkflow(expectedExport);
  const saved = oneWorkflow(savedExport);
  if (!expected.nodes.some(node => node?.notes === WORKFLOW_MARKER)) {
    throw new Error('Use the file written by generate as the first argument.');
  }
  const problems = [];
  for (const [key, label, value] of history) {
    if (saved.settings?.[key] !== value) problems.push('In workflow settings, set “' + label + '” to “Do not save”.');
  }
  if (saved.settings?.executionOrder !== 'v1') problems.push('Use v1 execution order.');
  if (Object.keys(saved.pinData ?? {}).length) problems.push('Remove pinned data before testing live probes.');
  if (!equal(edges(expected), edges(saved))) problems.push('The node connections differ from the generated workflow.');

  const executable = saved.nodes.filter(n => n.type !== 'n8n-nodes-base.stickyNote');
  const names = new Set(expected.nodes.map(node => node.name));
  const byName = new Map(executable.map(n => [n.name, n]));
  if (byName.size !== executable.length || executable.some(n => !names.has(n.name))) {
    problems.push('The saved workflow contains extra or duplicate executable nodes.');
  }
  const tables = new Set();
  for (const node of expected.nodes) {
    const actual = byName.get(node.name);
    const issue = message => problems.push(node.name + ' - ' + message);
    if (!actual || actual.type !== node.type || actual.typeVersion !== node.typeVersion) {
      issue('node is missing or has a different type or version.');
      continue;
    }
    if (actual.disabled || Boolean(actual.retryOnFail) !== Boolean(node.retryOnFail) ||
        Boolean(actual.alwaysOutputData) !== Boolean(node.alwaysOutputData) || actual.executeOnce ||
        (actual.onError ?? 'stopWorkflow') !== (node.onError ?? 'stopWorkflow')) issue('execution behavior changed.');
    if (node.notes === WORKFLOW_MARKER && actual.notes !== WORKFLOW_MARKER) issue('generated-workflow marker is missing.');
    for (const [type, ref] of Object.entries(node.credentials ?? {})) {
      if (actual.credentials?.[type]?.id !== ref.id) issue('select the ' + type + ' credential with ID ' + JSON.stringify(ref.id) + '.');
    }
    if (Object.keys(actual.credentials ?? {}).some(type => !Object.hasOwn(node.credentials ?? {}, type))) {
      issue('unexpected credential binding.');
    }
    if (node.parameters.dataTableId) {
      const ref = actual.parameters?.dataTableId;
      const target = node.parameters.dataTableId.value;
      if (ref?.__rl !== true || !['id', 'list'].includes(ref.mode) || typeof ref.value !== 'string' || !ref.value.trim() ||
          (ref.value.startsWith('=') && target !== automaticTableId) || ref.value === placeholder ||
          (target !== placeholder && ref.value !== target)) {
        issue('select the intended state table.');
      } else tables.add(ref.value);
    }
    if (!equal(parameters(node), parameters(actual))) issue('node parameters differ from the generated file.');
  }
  if (tables.size > 1) problems.push('Use the same state table in every branch.');
  return problems;
}
