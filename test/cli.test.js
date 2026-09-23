import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const command = fileURLToPath(new URL('../bin/n8n-credential-canary.js', import.meta.url));
const run = promisify(execFile);
const sourceWorkflow = { nodes: [
  { credentials: { gmailOAuth2: { id: 'fake-gmail-1', name: 'Example Gmail' } } },
  { credentials: { unknownExample: { id: 'fake-unknown', name: 'Example unsupported' } } },
] };

async function project(t) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'n8n-canary-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, 'workflows'));
  await writeFile(path.join(cwd, 'workflows', 'sample.json'), JSON.stringify(sourceWorkflow));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(N8N_|CANARY_|TELEGRAM_|SMTP_|EMAIL_)/i.test(key)));
  return { cwd, cli: (...args) => run(process.execPath, [command, ...args], { cwd, env }) };
}

test('generates an importable workflow and inventory, and reproduces both inside the input folder', async t => {
  const { cwd, cli } = await project(t);
  const args = ['generate', './workflows', '--out', 'workflows/canary.json', '--report', 'workflows/report.json'];
  const { stdout } = await cli(...args);
  assert.match(stdout, /1 monitored, 1 not monitored/);
  assert.match(stdout, /create or reuse the "Credential canary state" Data Table/);
  assert.match(stdout, /Monitor-only/);
  assert.match(stdout, /Not monitored: .*fake-unknown/);
  const canaryFile = path.join(cwd, 'workflows', 'canary.json');
  const reportFile = path.join(cwd, 'workflows', 'report.json');
  const workflow = await readFile(canaryFile, 'utf8');
  const report = await readFile(reportFile, 'utf8');
  assert.equal(JSON.parse(workflow).nodes.filter(n => n.type === 'n8n-nodes-base.httpRequest').length, 1);
  assert.equal(JSON.parse(report).notMonitored[0].id, 'fake-unknown');
  await cli(...args);
  assert.equal(await readFile(canaryFile, 'utf8'), workflow);
  assert.equal(await readFile(reportFile, 'utf8'), report);
  await cli('generate', 'workflows', '--out', canaryFile);
  assert.equal(await readFile(canaryFile, 'utf8'), workflow);
  assert.equal(await readFile(reportFile, 'utf8'), report);
});

test('accepts a negative Telegram group ID and blank optional .env values', async t => {
  const { cwd, cli } = await project(t);
  await writeFile(path.join(cwd, '.env'), 'N8N_URL=\nCANARY_TABLE_ID=\n');
  const { stdout } = await cli('generate', 'workflows', '--telegram-credential-id', 'fake-group-bot',
    '--telegram-chat-id', '-10012345');
  assert.doesNotMatch(stdout, /Monitor-only/);
  const workflow = JSON.parse(await readFile(path.join(cwd, 'canary.json'), 'utf8'));
  const send = workflow.nodes.find(node => node.type === 'n8n-nodes-base.telegram');
  assert.equal(send.parameters.chatId, '-10012345');
});

test('prints inventory-only guidance and a recovery action for an unbound credential', async t => {
  const { cwd, cli } = await project(t);
  await writeFile(path.join(cwd, 'workflows', 'sample.json'),
    JSON.stringify({ nodes: [{ credentials: { gmailOAuth2: 'Unbound example' } }] }));
  const { stdout } = await cli('generate', 'workflows', '--report', 'inventory.json');
  assert.match(stdout, /0 monitored, 1 not monitored/);
  assert.match(stdout, /Inventory only/);
  assert.match(stdout, /Rebind/);
  const inventory = JSON.parse(await readFile(path.join(cwd, 'inventory.json'), 'utf8'));
  assert.equal(inventory.notMonitored[0].id, null);
  const workflow = JSON.parse(await readFile(path.join(cwd, 'canary.json'), 'utf8'));
  assert.equal(workflow.nodes.some(node => node.type === 'n8n-nodes-base.httpRequest'), false);
});

test('checks saved imports locally without loading .env or modifying either file', async t => {
  const { cwd, cli } = await project(t);
  await cli('generate', 'workflows', '--out', 'expected file.json', '--table-id', 'fake-table',
    '--telegram-credential-id', 'fake-expected-bot', '--telegram-chat-id', '-101');
  const expected = await readFile(path.join(cwd, 'expected file.json'), 'utf8');
  const saved = path.join(cwd, 'saved file.json');
  await writeFile(saved, expected);
  await writeFile(path.join(cwd, '.env'), 'invalid env assignment');
  await assert.rejects(cli('check-import', 'expected file.json', './expected file.json'), /Export a separate saved copy/);
  assert.match((await cli('check-import', 'expected file.json', 'saved file.json')).stdout, /Import check passed/);
  const changed = JSON.parse(expected);
  changed.nodes.find(node => node.type === 'n8n-nodes-base.telegram').credentials.telegramApi.id = 'fake-wrong-bot';
  const changedBytes = JSON.stringify(changed);
  await writeFile(saved, changedBytes);
  await assert.rejects(cli('check-import', 'expected file.json', 'saved file.json'),
    err => err.code === 1 && /Import check failed/.test(err.stderr));
  assert.equal(await readFile(path.join(cwd, 'expected file.json'), 'utf8'), expected);
  assert.equal(await readFile(saved, 'utf8'), changedBytes);
});

test('protects the input export and rejects a shared destination before either file changes', async t => {
  const { cwd, cli } = await project(t);
  const file = path.join(cwd, 'workflows', 'sample.json');
  const original = await readFile(file, 'utf8');
  await assert.rejects(cli('generate', './workflows', '--out', file), /Choose another output path/);
  assert.equal(await readFile(file, 'utf8'), original);
  await assert.rejects(cli('generate', './workflows', '--report', 'canary.json'), /must be different/);
  await assert.rejects(readFile(path.join(cwd, 'canary.json')), { code: 'ENOENT' });
});

test('creates outputs exclusively when the filesystem rejects hard links', async t => {
  const { cwd } = await project(t);
  const preload = path.join(cwd, 'deny-hardlinks.mjs');
  await writeFile(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "fs.promises.link = async (temp, target) => {",
    "  if (path.basename(target) === process.env.CANARY_TEST_RACE) await fs.promises.writeFile(target, 'existing file');",
    "  if (process.env.CANARY_TEST_EDIT) await fs.promises.writeFile(process.env.CANARY_TEST_EDIT, 'user edit');",
    "  throw Object.assign(new Error('Hard links unavailable'), { code: 'EPERM' });",
    "};",
    "syncBuiltinESMExports();",
  ].join('\n'));
  const env = { ...process.env, N8N_URL: 'https://n8n.example.test', CANARY_TABLE_ID: 'fake-state' };
  for (const key of Object.keys(env)) if (/^(TELEGRAM_|SMTP_|EMAIL_)/.test(key)) delete env[key];
  const args = ['--import', './deny-hardlinks.mjs', command, 'generate', 'workflows'];
  await run(process.execPath, [...args, '--out', 'first.json'], { cwd, env });
  assert.ok(JSON.parse(await readFile(path.join(cwd, 'first.json'), 'utf8')).nodes.length > 0);
  await assert.rejects(run(process.execPath, [...args, '--out', 'racing.json'], {
    cwd, env: { ...env, CANARY_TEST_RACE: 'racing.json' },
  }), /EEXIST/);
  assert.equal(await readFile(path.join(cwd, 'racing.json'), 'utf8'), 'existing file');
  const inventory = path.join(cwd, 'inventory.json');
  for (const previous of [null, '{"monitored":[],"notMonitored":[]}\n']) {
    if (previous !== null) await writeFile(inventory, previous);
    const target = path.join(cwd, previous === null ? 'race-new.json' : 'race-existing.json');
    await assert.rejects(run(process.execPath, [...args, '--out', target, '--report', inventory], {
      cwd, env: { ...env, CANARY_TEST_RACE: path.basename(target) },
    }), /EEXIST/);
    assert.equal(await readFile(target, 'utf8'), 'existing file');
    if (previous === null) await assert.rejects(readFile(inventory), { code: 'ENOENT' });
    else assert.equal(await readFile(inventory, 'utf8'), previous);
  }
  const changed = path.join(cwd, 'first.json');
  await assert.rejects(run(process.execPath, [...args, '--out', changed, '--report', 'new report.json'], {
    cwd, env: { ...env, CANARY_TEST_EDIT: changed },
  }), /changed during generation/);
  assert.equal(await readFile(changed, 'utf8'), 'user edit');
  await assert.rejects(readFile(path.join(cwd, 'new report.json')), { code: 'ENOENT' });
});

test('reads API settings from .env while --base-url controls only links', async t => {
  const { cwd, cli } = await project(t);
  let hits = 0;
  let authHeader;
  const server = http.createServer((req, res) => {
    hits++;
    authHeader = req.headers['x-n8n-api-key'];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [sourceWorkflow], nextCursor: null }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await writeFile(path.join(cwd, '.env'), [
    'N8N_URL=http://127.0.0.1:' + server.address().port,
    'N8N_API_KEY=fake-secret-marker',
    'CANARY_TABLE_ID=fake-state-table',
    '',
  ].join('\n'));
  const { stdout, stderr } = await cli('generate', '--from-api', '--base-url', 'https://n8n.example.test');
  assert.equal(hits, 1);
  assert.equal(authHeader, 'fake-secret-marker');
  assert.doesNotMatch(stdout, /create or reuse the "Credential canary state" Data Table/);
  const workflow = await readFile(path.join(cwd, 'canary.json'), 'utf8');
  assert.match(workflow, /fake-state-table/);
  assert.doesNotMatch(workflow + stdout + stderr, /fake-secret-marker/);
});
