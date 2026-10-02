// This driver runs only inside the offline Docker container created by smoke.mjs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { startCaptures } from './captures.mjs';
import { bodyMarker, botMarker, credentials, tokenMarker, workflowId } from './fixture.mjs';

const root = 'http://127.0.0.1:5678';
function n8n(...args) {
  const result = spawnSync('n8n', args, { stdio: 'ignore' });
  assert.equal(result.status, 0, 'n8n ' + args[0] + ' failed');
}
const workflowPath = '/tmp/smoke-workflows.json';
const workflows = JSON.parse(readFileSync(0));
writeFileSync('/tmp/smoke-creds.json', JSON.stringify(credentials), { mode: 0o600 });
n8n('import:credentials', '--input=/tmp/smoke-creds.json');
// Size the startup allowance after initial database migrations. n8n chooses its
// own second inside this minute; the following hourly tick is beyond the test deadline.
const due = Math.ceil((Date.now() + 90_000) / 60_000) * 60_000;
const clock = workflows.find(w => w.id === workflowId).nodes.find(n => n.type.endsWith('.scheduleTrigger'));
const [interval] = clock.parameters.rule.interval;
assert.equal(interval.field, 'hours');
assert.equal(interval.hoursInterval, 1);
interval.triggerAtMinute = new Date(due).getUTCMinutes();
writeFileSync(workflowPath, JSON.stringify(workflows));
n8n('import:workflow', '--input=' + workflowPath);
for (const flow of workflows) n8n('publish:workflow', '--id=' + flow.id);

function call(path) {
  return fetch(root + '/webhook/' + path, { method: 'POST', signal: AbortSignal.timeout(20_000) });
}

function decodeEmail(raw) {
  const split = raw.indexOf('\r\n\r\n');
  assert.ok(split > 0, 'SMTP capture has MIME headers');
  const headers = raw.slice(0, split);
  let body = raw.slice(split + 4);
  if (/Content-Transfer-Encoding: base64/i.test(headers)) body = Buffer.from(body, 'base64').toString();
  if (/Content-Transfer-Encoding: quoted-printable/i.test(headers)) {
    body = Buffer.from(body.replace(/=\r\n/g, '').replace(/=([a-f\d]{2})/gi,
      (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8');
  }
  assert.ok(/^Content-Type: text\/plain/im.test(headers), 'SMTP uses text/plain');
  assert.ok(/^To: to@example.invalid$/im.test(headers) && /^From: from@example.invalid$/im.test(headers),
    'SMTP addresses match the fixture');
  return { headers, body };
}

// Each channel encounters a different outage, allowing its acknowledgment to be checked independently.
const steps = [
  // status, HTTP, Telegram attempted/delivered, SMTP attempted/delivered, acknowledged health per channel.
  ['ok',         200, 0, 0, 0, 0, 'ok',      'ok'],
  ['auth_error', 200, 1, 1, 1, 0, 'failing', 'ok'],
  ['auth_error', 200, 1, 1, 2, 1, 'failing', 'failing'],
  ['error',      429, 1, 1, 2, 1, 'failing', 'failing'],
  ['ok',         200, 2, 2, 3, 2, 'ok',      'ok'],
  ['ok',         200, 2, 2, 3, 2, 'ok',      'ok'],
  ['auth_error', 200, 3, 2, 4, 3, 'ok',      'failing'],
  ['auth_error', 200, 4, 3, 4, 3, 'failing', 'failing'],
  ['ok',         200, 5, 4, 5, 4, 'ok',      'ok'],
];

const { capture, renewal, close } = await startCaptures();
const logPath = '/tmp/smoke-n8n.log';
const log = openSync(logPath, 'w');
const server = spawn('n8n', ['start'], { stdio: ['ignore', log, log] });
closeSync(log);
try {
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    assert.equal(server.exitCode, null, 'n8n exited before publishing the workflows');
    try { ready = (await fetch(root + '/healthz/readiness')).ok; } catch { /* n8n is starting. */ }
    if (!ready) await delay(500);
  }
  assert.ok(ready, 'n8n did not register the published workflows in time');
  console.log('Waiting for the published hourly trigger in UTC minute %d.', interval.triggerAtMinute);
  let baseline;
  while (!baseline && Date.now() < due + 90_000) {
    assert.equal(server.exitCode, null, 'n8n exited before the scheduled baseline');
    if (capture.calls) {
      const audit = await call('inspect-state');
      assert.ok(audit.ok, 'baseline audit workflow executed');
      baseline = (await audit.json())[0];
    }
    if (!baseline) await delay(500);
  }
  assert.ok(baseline, 'the published hourly schedule did not persist a baseline');
  let rowId;
  let tableId;
  for (const [i, [status, http, tgAttempts, tgCount, mailAttempts, mailCount, tgHealth, mailHealth]] of steps.entries()) {
    if (i > 0) {
      const run = await call('advance');
      assert.equal(run.status, 200, 'advance workflow ' + (i + 1));
    }
    const audit = await call('inspect-state');
    assert.ok(audit.ok, 'audit workflow executed');
    const rows = await audit.json();
    assert.equal(rows.length, 1, 'one row for the monitored credential');
    const [row] = rows;
    assert.ok(typeof row.tableId === 'string' && row.tableId.length > 0, 'audit returned the created table ID');
    tableId ??= row.tableId;
    assert.equal(row.tableId, tableId, 'default setup reused its table');
    rowId ??= row.id;
    assert.equal(row.id, rowId);
    assert.equal(row.credentialId, 'fake-smoke-slack');
    assert.equal(row.type, 'slackOAuth2Api');
    assert.equal(row.status, status);
    assert.equal(row.httpStatus, http);
    assert.ok(Number.isFinite(Date.parse(row.checkedAt)));
    assert.ok(![bodyMarker, tokenMarker, botMarker].some(s => JSON.stringify(row).includes(s)), 'state is sanitized');
    assert.deepEqual([row.telegramHealth, row.emailHealth], [tgHealth, mailHealth], 'last delivered health per channel');
    assert.deepEqual([capture.telegramAttempts, capture.telegram.length, capture.emailAttempts, capture.emails.length],
      [tgAttempts, tgCount, mailAttempts, mailCount], 'delivery counts at observation ' + (i + 1));
    assert.equal(capture.calls, i + 1);
    assert.equal(capture.signed, i + 1);
    console.log('Observation %d: %s (HTTP %d), accepted Telegram %d, SMTP %d', i + 1, status, http, tgCount, mailCount);
  }
  assert.equal(capture.unexpected, 0, 'only the expected local endpoints received requests');
  await renewal.verify(call);
  for (const [i, telegram] of capture.telegram.entries()) {
    const incident = i % 2 === 0;
    const { headers, body } = decodeEmail(capture.emails[i]);
    assert.equal(String(telegram.chat_id), '-42');
    assert.equal(telegram.parse_mode, 'HTML');
    assert.ok(telegram.text.includes('Mailbox &lt;QA&gt; &amp; sales'), 'Telegram escapes its HTML message');
    assert.ok(body.includes('Mailbox <QA> & sales'), 'email preserves plain-text credential name');
    const title = incident ? 'Credential failing' : 'Credential recovered';
    assert.ok(headers.includes('Subject: ' + title), 'email subject matches transition');
    for (const text of [telegram.text, body]) {
      assert.ok(text.includes(title) && text.includes(root + '/home/credentials/fake-smoke-slack'), 'alert contains status and link');
      if (incident) assert.ok(text.includes('Reconnect'), 'incident includes fix');
      assert.ok(![bodyMarker, tokenMarker, botMarker].some(s => text.includes(s)), 'alert is sanitized');
    }
  }
  const db = new DatabaseSync('/home/node/.n8n/database.sqlite', { readOnly: true });
  const allRecords = db.prepare(`
    SELECT e.workflowId, e.mode, e.deletedAt, d.data
    FROM execution_data d JOIN execution_entity e ON e.id = d.executionId
    WHERE e.workflowId IN (?, ?)
  `).all(workflowId, 'OfflineOAuthRenewal');
  db.close();
  const stored = allRecords.filter(row => row.workflowId === workflowId);
  assert.equal(stored.filter(row => row.mode === 'trigger').length, 1, 'exactly one native clock execution');
  assert.equal(stored.filter(row => row.mode === 'webhook').length, 8, 'eight deliberate webhook executions');
  const hasMarker = payload => [tokenMarker, botMarker, bodyMarker, 'synthetic-renewal-'].some(marker => payload.includes(marker));
  const marked = allRecords.filter(row => hasMarker(row.data)).length;
  const probeOutput = stored.filter(row => row.data.includes('"Probe 1"')).length;
  console.log('Execution storage: %d records, %d soft-deleted, %d with a probe node result, %d with a private marker.',
    stored.length, stored.filter(row => row.deletedAt).length, probeOutput, marked);
  assert.equal(marked, 0, 'saved canary execution data contains no token or response-body markers');
  assert.equal(probeOutput, 0, 'n8n saved no raw probe node output');
  const logs = readFileSync(logPath, 'utf8');
  assert.ok(!hasMarker(logs), 'n8n logs contain no token or body markers');
  console.log('Verified native scheduling, automatic table reuse, both delivery retries, message formatting, and execution privacy.');
} finally {
  server.kill('SIGTERM');
  close();
}
