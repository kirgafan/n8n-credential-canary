import { isDeepStrictEqual } from 'node:util';
import { classifyProbe } from './classify.js';
import { instanceUrl, WORKFLOW_MARKER } from './inputs.js';
import { automaticTableId, buildStateNodes, createStateTableNode } from './state.js';

const prefix = 'n8n-nodes-base.';
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function templateNodes(template) {
  function find(type) {
    const matches = Array.isArray(template?.nodes) ? template.nodes.filter(node => node?.type === prefix + type) : [];
    if (matches.length !== 1 || typeof matches[0].typeVersion !== 'number') {
      throw new Error('The reference export must contain one Schedule Trigger and one HTTP Request.');
    }
    return matches[0];
  }
  const schedule = find('scheduleTrigger');
  const http = find('httpRequest');
  const interval = schedule.parameters?.rule?.interval;
  const params = http.parameters;
  const format = params?.options?.response?.response?.responseFormat;
  const field = params?.options?.response?.response?.outputPropertyName;
  // Match the exported options before copying them. Other options can add a proxy or change TLS.
  const expectedOptions = {
    redirect: { redirect: { followRedirects: false } },
    response: { response: {
      fullResponse: true, neverError: true, responseFormat: format,
      ...(field === undefined ? {} : { outputPropertyName: field }),
    } },
    timeout: 10_000,
  };
  if (interval?.length !== 1 || interval[0]?.field !== 'hours' ||
      params?.authentication !== 'predefinedCredentialType' || !http.credentials?.[params.nodeCredentialType]?.id ||
      !['text', 'json'].includes(format) || (field !== undefined && !['data', 'body'].includes(field)) ||
      http.onError !== 'continueErrorOutput' || http.retryOnFail || !isDeepStrictEqual(params.options, expectedOptions)) {
    throw new Error('Reference settings differ from the supported editor export. See templates/probe.n8n.json.');
  }
  return { schedule, http };
}

function validateMap(probes) {
  if (!isRecord(probes)) throw new Error('Expected a credential-type map in the probes file.');
  for (const [type, probe] of Object.entries(probes)) {
    let url;
    try { url = new URL(probe?.url); } catch { /* Invalid below. */ }
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(type) || !['GET', 'POST'].includes(probe?.method) ||
        url?.protocol !== 'https:' || url.username || url.password || url.hash ||
        typeof probe.url !== 'string' || !probe.url.startsWith('https://') || /[\s{}]/.test(probe.url)) {
      throw new Error('Each probe needs a credential type, GET or POST, and a literal HTTPS endpoint.');
    }
    const rule = probe.bodyRule;
    if (rule === undefined) continue;
    const literal = ['string', 'boolean', 'number'].includes(typeof rule?.equals);
    const typed = ['string', 'array'].includes(rule?.type);
    if (!isRecord(rule) || typeof rule.field !== 'string' || !rule.field ||
        (Object.hasOwn(rule, 'equals') ? !literal || Object.hasOwn(rule, 'type') : !typed) ||
        ((rule.authErrors !== undefined || rule.errorField !== undefined) &&
          (typeof rule.errorField !== 'string' || !rule.errorField || !Array.isArray(rule.authErrors) ||
          !rule.authErrors.every(code => typeof code === 'string')))) {
      throw new Error('Invalid bodyRule for ' + type + '. Set field and either equals or type. Pair errorField with authErrors.');
    }
  }
}

function checkOptions(options) {
  for (const group of [
    { telegramCredentialId: 'TELEGRAM_CREDENTIAL_ID', telegramChatId: 'TELEGRAM_CHAT_ID' },
    { smtpCredentialId: 'SMTP_CREDENTIAL_ID', emailFrom: 'EMAIL_FROM', emailTo: 'EMAIL_TO' },
  ]) {
    const keys = Object.keys(group);
    const missing = keys.filter(key => !options[key]);
    if (missing.length && missing.length !== keys.length) {
      throw new Error('Missing alert settings: ' + missing.map(key => group[key]).join(', ') + '.');
    }
  }
  for (const key of ['tableId', 'telegramCredentialId', 'telegramChatId', 'smtpCredentialId', 'emailFrom', 'emailTo']) {
    const value = options[key];
    if (value && (typeof value !== 'string' || !value.trim() || value.trimStart().startsWith('=') || /[\r\n\0]/.test(value))) {
      throw new Error('Use literal single-line values for Data Table and alert settings.');
    }
  }
  if (!Number.isInteger(options.intervalHours) || options.intervalHours < 1 || options.intervalHours > 23) {
    throw new Error('Schedule interval must be a whole number from 1 to 23 hours.');
  }
}

const link = node => ({ node, type: 'main', index: 0 });

export function generateCanary({ credentials, probes, template, ...settings }) {
  const options = { intervalHours: 1, ...settings };
  options.baseUrl = instanceUrl(options.baseUrl ?? 'http://localhost:5678').href;
  checkOptions(options);
  validateMap(probes);
  const { schedule, http } = templateNodes(template);
  const trigger = {
    id: 'canary-schedule', name: 'Check credentials', type: schedule.type, typeVersion: schedule.typeVersion,
    position: [0, 0], notes: WORKFLOW_MARKER,
    parameters: { rule: { interval: [{ field: schedule.parameters.rule.interval[0].field, hoursInterval: options.intervalHours }] } },
  };
  const nodes = [trigger];
  const connections = { [trigger.name]: { main: [[]] } };
  const hasProbe = credentials.some(credential => credential.id != null && Object.hasOwn(probes, credential.type));
  let start = trigger;
  if (hasProbe && !options.tableId) {
    const table = createStateTableNode();
    trigger.position = [-460, 0];
    nodes.push(table);
    connections[trigger.name].main[0].push(link(table.name));
    connections[table.name] = { main: [[]] };
    options.tableId = automaticTableId;
    start = table;
  }
  const report = { monitored: [], notMonitored: [] };
  for (const { id, name, type } of credentials) {
    const credential = { id, name, type };
    if (id == null) {
      report.notMonitored.push({ ...credential, reason: 'No credential ID. Rebind in n8n and re-export.' });
      continue;
    }
    if (!Object.hasOwn(probes, type)) {
      report.notMonitored.push({ ...credential, reason: 'No configured probe' });
      continue;
    }
    report.monitored.push(credential);
    const index = report.monitored.length;
    const y = (index - 1) * 380;
    const probe = probes[type];
    // Copy the verified editor settings. Keep unrelated headers, bodies, code, and instance metadata out.
    const request = {
      id: 'canary-probe-' + index, name: 'Probe ' + index, type: http.type, typeVersion: http.typeVersion,
      // n8n can bind a stale ID to a different credential with the same name during import.
      position: [240, y], credentials: { [type]: { id, name: '' } },
      notes: type + ' · ' + name, onError: http.onError, retryOnFail: false,
      parameters: {
        ...(probe.method === 'GET' ? {} : { method: probe.method }), url: probe.url,
        authentication: http.parameters.authentication, nodeCredentialType: type,
        options: structuredClone(http.parameters.options),
      },
    };
    const rule = probe.bodyRule ? { bodyRule: probe.bodyRule } : {};
    const normalize = {
      id: 'canary-result-' + index, name: 'Normalize ' + index, type: prefix + 'code', typeVersion: 2,
      position: [470, y], parameters: {
        jsCode: classifyProbe.toString() + '\nreturn [{ json: classifyProbe(' + JSON.stringify(credential) + ', ' +
          JSON.stringify(rule) + ', $input.first().json) }];',
      },
    };
    const state = buildStateNodes({ ...options, index, position: [700, y], normalizeName: normalize.name });
    nodes.push(request, normalize, ...state.nodes);
    connections[start.name].main[0].push(link(request.name));
    connections[request.name] = { main: [[link(normalize.name)], [link(normalize.name)]] };
    connections[normalize.name] = { main: [[link(state.entry)]] };
    Object.assign(connections, state.connections);
  }
  const workflow = {
    name: 'OAuth credential canary', active: false, nodes, connections,
    settings: {
      executionOrder: 'v1', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none',
      saveManualExecutions: false, saveExecutionProgress: false,
    },
  };
  return { workflow, report };
}
