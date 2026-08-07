import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractCredentials, instanceUrl, readApiWorkflows, readFolderWorkflows, WORKFLOW_MARKER } from '../src/inputs.js';

const gmail = { id: 'fake-gmail', name: 'Demo Gmail' };
const slack = { id: 'fake-slack', name: 'Demo Slack' };
const workflow = credentials => ({ nodes: [{ credentials }] });

test('extracts all credential references and dedupes on the type and ID pair', () => {
  const other = { id: gmail.id, name: 'Demo unknown' };
  const found = extractCredentials([
    workflow({ gmailOAuth2: gmail, slackOAuth2Api: slack }),
    workflow({ gmailOAuth2: { ...gmail, name: 'Older name' }, unknownType: other }),
    { nodes: [{}] },
    workflow({ gmailOAuth2: { id: 'fake-second-gmail', name: gmail.name } }),
  ]);
  assert.deepEqual(found, [
    { ...gmail, type: 'gmailOAuth2' },
    { id: 'fake-second-gmail', name: gmail.name, type: 'gmailOAuth2' },
    { ...slack, type: 'slackOAuth2Api' },
    { ...other, type: 'unknownType' },
  ]);
});

test('skips generated workflows even after an import or rename', () => {
  assert.deepEqual(extractCredentials([
    { name: 'My canary', nodes: [{ notes: WORKFLOW_MARKER }, { credentials: { other: slack } }] },
    workflow({ gmailOAuth2: gmail }),
  ]), [{ ...gmail, type: 'gmailOAuth2' }]);
});

test('keeps numeric IDs and reports name-only, null, and unbound references without guessing', () => {
  assert.deepEqual(extractCredentials([
    workflow({ demo: { id: 12345, name: 'Example' } }),
    workflow({ demo: { id: '12345' } }),
    workflow({ demo: 'Example' }), workflow({ demo: { id: null, name: 'Example' } }),
    workflow({ demo: null }), workflow({ demo: { id: '' } }),
  ]), [
    { type: 'demo', id: null, name: '(unnamed credential)' },
    { type: 'demo', id: null, name: 'Example' },
    { type: 'demo', id: '12345', name: 'Example' },
  ]);
  for (const ref of [false, 0, [], { id: false }, { id: [] }]) {
    assert.throws(() => extractCredentials([workflow({ demo: ref })]), /Rebind/);
  }
});

test('reads editor and bundled CLI exports recursively and excludes existing output', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'canary-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'nested'));
  const a = workflow({ gmailOAuth2: gmail });
  const b = workflow({ slackOAuth2Api: slack });
  const output = path.join(root, 'output.json');
  await writeFile(output, 'excluded');
  await writeFile(path.join(root, 'single.JSON'), '\uFEFF' + JSON.stringify(a));
  await writeFile(path.join(root, 'nested', 'all.json'), JSON.stringify([a, b]));
  await writeFile(path.join(root, 'nested', 'README.md'), '# Exports');
  const workflows = await readFolderWorkflows(root, { excludePaths: [output] });
  assert.equal(workflows.length, 3);
  assert.equal(extractCredentials(workflows).length, 2);
});

test('folder input reports a parse problem without exposing input bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'canary-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(readFolderWorkflows(root), /No workflow exports/);
  await writeFile(path.join(root, 'broken.json'), 'sensitive-test-marker');
  await assert.rejects(readFolderWorkflows(root), { message: 'Invalid workflow JSON in broken.json.' });
});

test('API pagination uses the same endpoint and treats the cursor as opaque data', async () => {
  const calls = [];
  const nextCursor = 'https://other.example/a?private=x+y#z';
  const pages = [
    { data: [workflow({ gmailOAuth2: gmail })], nextCursor },
    { data: [workflow({ slackOAuth2Api: slack })], nextCursor: null },
  ];
  const rows = await readApiWorkflows({
    baseUrl: 'https://n8n.example/nested/api/v1/', apiKey: 'fake-api-key',
    fetchImpl: async (href, options) => {
      calls.push({ url: new URL(href), options });
      return Response.json(pages.shift());
    },
  });
  assert.equal(rows.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.searchParams.has('cursor'), false);
  assert.equal(calls[1].url.searchParams.get('cursor'), nextCursor);
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://n8n.example');
    assert.equal(call.url.pathname, '/nested/api/v1/workflows');
    assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.headers['X-N8N-API-KEY'], 'fake-api-key');
  }
});

test('API errors and malformed responses omit response content and credential material', async () => {
  const input = { baseUrl: 'https://n8n.example', apiKey: 'fake-api-key' };
  for (const [response, expected] of [
    [() => new Response('sensitive-test-marker', { status: 403 }), 'n8n workflows API returned HTTP 403.'],
    [() => new Response('sensitive-test-marker'), 'The n8n workflows API returned invalid JSON.'],
    [() => Response.json({ data: {}, note: 'sensitive-test-marker' }), 'The n8n workflows API returned an invalid page.'],
    [() => Response.json({ data: [], nextCursor: 'sensitive-test-marker' }), 'The n8n workflows API returned an invalid or repeated pagination cursor.'],
  ]) {
    await assert.rejects(readApiWorkflows({ ...input, fetchImpl: response }), { message: expected });
  }
  await assert.rejects(readApiWorkflows({ ...input, apiKey: '' }), /N8N_API_KEY/);
  for (const value of ['https://fake:password@n8n.example', 'ftp://n8n.example', 'invalid']) {
    assert.throws(() => instanceUrl(value), /N8N_URL/);
  }
});
