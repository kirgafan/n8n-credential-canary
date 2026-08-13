import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseArgs, readEnvironment } from '../src/args.js';

test('takes the requested folder and API forms, with hourly default', () => {
  assert.deepEqual(parseArgs(['generate', './workflows']), {
    help: false, folder: './workflows', fromApi: false, out: 'canary.json', intervalHours: 1,
  });
  assert.deepEqual(parseArgs(['generate', '--from-api', '--out', 'custom.json', '--interval-hours', '3']), {
    help: false, folder: undefined, fromApi: true, out: 'custom.json', intervalHours: 3,
  });
  assert.deepEqual(parseArgs(['generate', '--help']), { help: true });
  assert.deepEqual(parseArgs(['-h']), { help: true });
});

test('parses template, mapping, state and notification options', () => {
  const args = parseArgs([
    'generate', 'flows', '--template', 'export.json', '--probes', 'probes.json', '--table-id', 'fake-table',
    '--telegram-credential-id', 'fake-bot', '--telegram-chat-id=-42',
    '--smtp-credential-id', 'fake-smtp', '--email-from', 'from@example.test', '--email-to', 'to@example.test',
    '--base-url', 'https://n8n.example', '--report', 'report.json',
  ]);
  assert.equal(args.template, 'export.json');
  assert.equal(args.probes, 'probes.json');
  assert.equal(args.tableId, 'fake-table');
  assert.equal(args.telegramCredentialId, 'fake-bot');
  assert.equal(args.telegramChatId, '-42');
  assert.equal(args.smtpCredentialId, 'fake-smtp');
  assert.equal(args.emailFrom, 'from@example.test');
  assert.equal(args.emailTo, 'to@example.test');
  assert.equal(args.baseUrl, 'https://n8n.example');
  assert.equal(args.report, 'report.json');
});

test('takes two local exports for check-import and rejects generate options', () => {
  assert.deepEqual(parseArgs(['check-import', 'expected canary.json', 'saved.json']), {
    command: 'check-import', expected: 'expected canary.json', saved: 'saved.json',
  });
  for (const extra of [[], ['only.json'], ['one', 'two', 'three'], ['one', 'two', '--from-api'],
    ['one', 'two', '--out', 'untouched.json']]) {
    assert.throws(() => parseArgs(['check-import', ...extra]), /check-import EXPECTED/);
  }
});

test('rejects missing, conflicting and ambiguous sources, and invalid option values', () => {
  for (const argv of [
    [], ['inspect'], ['generate'], ['generate', 'folder', '--from-api'], ['generate', 'one', 'two'],
    ['generate', 'folder', '--out'], ['generate', 'folder', '--out='], ['generate', 'folder', '--typo'],
    ...['0', '-1', '0.5', '1.5', '1e1', '24', 'NaN'].map(value =>
      ['generate', 'folder', `--interval-hours=${value}`]),
  ]) assert.throws(() => parseArgs(argv));
});

test('reads literal dotenv values and gives existing environment settings precedence', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'canary-env-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { N8N_URL: 'https://env.example' };
  assert.deepEqual(await readEnvironment(cwd, env), env);
  await writeFile(path.join(cwd, '.env'), [
    '# test fixture', 'export N8N_URL = "http://file.example" # URL',
    "N8N_API_KEY='fake#key'", 'SAMPLE = plain value   # inline comment', 'EMPTY=', '',
  ].join('\r\n'));
  assert.deepEqual(await readEnvironment(cwd, env), {
    ...env, N8N_API_KEY: 'fake#key', SAMPLE: 'plain value', EMPTY: '',
  });
  await writeFile(path.join(cwd, '.env'), 'sensitive-test-marker');
  await assert.rejects(readEnvironment(cwd, env), { message: 'Invalid .env assignment on line 1. Use a single-line KEY=value.' });
});
