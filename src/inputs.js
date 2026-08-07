import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export const WORKFLOW_MARKER = 'n8n-credential-canary:generated:v1';

export function isInventory(value) {
  if (!Array.isArray(value?.monitored) || !Array.isArray(value?.notMonitored) ||
      Object.keys(value).some(key => key !== 'monitored' && key !== 'notMonitored')) return false;
  const reference = item => typeof item?.type === 'string' && typeof item.name === 'string';
  return value.monitored.every(item => reference(item) && typeof item.id === 'string') &&
    value.notMonitored.every(item => reference(item) && (item.id === null || typeof item.id === 'string') &&
      typeof item.reason === 'string');
}

function workflowsInExport(value, source) {
  // The editor downloads one workflow. The n8n export CLI can bundle an array.
  const workflows = Array.isArray(value) ? value : [value];
  if (workflows.some(workflow => !Array.isArray(workflow?.nodes))) {
    throw new Error(`Expected an n8n workflow with a nodes array in ${source}.`);
  }
  return workflows;
}

export async function readFolderWorkflows(folder, { excludePaths = [] } = {}) {
  const excluded = excludePaths.map(file => path.resolve(file));
  const workflows = [];

  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (excluded.some(exclusion => path.relative(exclusion, file) === '')) continue;
      if (entry.isDirectory()) {
        await visit(file);
      } else if (entry.isFile() && path.extname(file).toLowerCase() === '.json') {
        const source = path.relative(folder, file);
        const content = await readFile(file, 'utf8');
        let value;
        try {
          value = JSON.parse(content.replace(/^\uFEFF/, ''));
        } catch {
          // JSON.parse on some Node versions includes input bytes in its message.
          throw new Error(`Invalid workflow JSON in ${source}.`);
        }
        if (!isInventory(value)) {
          for (const workflow of workflowsInExport(value, source)) workflows.push(workflow);
        }
      }
    }
  }

  await visit(path.resolve(folder));
  if (workflows.length === 0) throw new Error('No workflow exports found in the input folder.');
  return workflows;
}

export function instanceUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Set N8N_URL to the absolute URL of your n8n instance.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('N8N_URL must be an HTTP(S) instance URL without credentials, query, or fragment.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/, '') + '/';
  return url;
}

export async function readApiWorkflows({ baseUrl, apiKey, fetchImpl = fetch }) {
  const url = new URL('api/v1/workflows', instanceUrl(baseUrl));
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('Set N8N_API_KEY for --from-api.');
  url.searchParams.set('limit', '100');
  const workflows = [];
  const seen = new Set();
  for (;;) {
    let response;
    try {
      response = await fetchImpl(url.href, {
        headers: { Accept: 'application/json', 'X-N8N-API-KEY': apiKey },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error('Could not reach the n8n workflows API. Check N8N_URL and connectivity.');
    }
    if (!response.ok) throw new Error(`n8n workflows API returned HTTP ${response.status}.`);
    let page;
    try {
      page = await response.json();
    } catch {
      throw new Error('The n8n workflows API returned invalid JSON.');
    }
    if (!Array.isArray(page?.data)) throw new Error('The n8n workflows API returned an invalid page.');
    for (const workflow of workflowsInExport(page.data, 'the API response')) workflows.push(workflow);
    const cursor = page.nextCursor;
    if (cursor == null || cursor === '') return workflows;
    if (typeof cursor !== 'string' || seen.has(cursor)) {
      throw new Error('The n8n workflows API returned an invalid or repeated pagination cursor.');
    }
    seen.add(cursor);
    url.searchParams.set('cursor', cursor);
  }
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function credentialReference(type, ref) {
  const source = typeof ref === 'string' ? { name: ref } : (ref ?? {});
  const validId = source.id == null || typeof source.id === 'string' || Number.isSafeInteger(source.id);
  if (!type.trim() || typeof source !== 'object' || Array.isArray(source) || !validId) {
    throw new Error('Invalid node credential reference. Rebind it in n8n and re-export.');
  }
  const sourceId = String(source.id ?? '');
  const id = sourceId.trim() ? sourceId : null;
  const name = typeof source.name === 'string' && source.name.trim() ? source.name : (id ?? '(unnamed credential)');
  return { id, name, type };
}

export function extractCredentials(workflows) {
  const credentials = new Map();
  for (const workflow of workflows) {
    if (workflow.nodes.some(node => node?.notes === WORKFLOW_MARKER)) continue;
    for (const node of workflow.nodes) {
      if (!node || typeof node !== 'object') throw new Error('Invalid node in workflow export.');
      if (node.credentials == null) continue;
      if (typeof node.credentials !== 'object' || Array.isArray(node.credentials)) {
        throw new Error('Invalid node credential map. Re-export the workflow from n8n.');
      }
      for (const [type, ref] of Object.entries(node.credentials)) {
        const credential = credentialReference(type, ref);
        const { id, name } = credential;
        // Old exports may carry only a display name. Two credentials can share that name.
        const key = id === null ? JSON.stringify([type, null, name]) : JSON.stringify([type, id]);
        if (!credentials.has(key)) credentials.set(key, credential);
      }
    }
  }
  return [...credentials.values()].sort((left, right) =>
    compareText(left.type, right.type) || compareText(left.id ?? '', right.id ?? '') || compareText(left.name, right.name));
}
