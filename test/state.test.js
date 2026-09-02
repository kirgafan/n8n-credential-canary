import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildStateNodes, prepareState, pendingAlert } from '../src/state.js';

const baseUrl = 'https://editor.example.invalid/n8n';
const both = ['telegram', 'email'];
const observation = {
  credentialId: 'fake/id', name: 'Mailbox <test> & sales', type: 'gmailOAuth2',
  status: 'ok', httpStatus: 200, message: 'Probe succeeded.', checkedAt: '2026-11-01T12:00:00Z',
};
const failure = {
  ...observation, status: 'auth_error', httpStatus: 401, message: 'Provider rejected the credentials.',
};

test('first observation establishes a silent baseline, regardless of initial health', () => {
  for (const current of [observation, failure]) {
    const stored = prepareState({ ...current, body: { token: 'fake-private' } }, {}, both);
    assert.equal(stored.httpStatus, current.httpStatus);
    assert.equal(stored.checkedAt, current.checkedAt);
    assert.equal(Object.hasOwn(stored, 'body'), false);
    for (const channel of both) assert.equal(pendingAlert(stored, channel, baseUrl), null);
  }
});

test('failed delivery is retried only on the unacknowledged channel', () => {
  const baseline = prepareState(observation, {}, both);
  const failed = prepareState(failure, baseline, both);
  const telegram = pendingAlert(failed, 'telegram', baseUrl);
  const email = pendingAlert(failed, 'email', baseUrl);
  assert.match(telegram.text, /Mailbox &lt;test&gt; &amp; sales/);
  assert.match(email.text, /Mailbox <test> & sales/);
  assert.ok(email.text.includes(baseUrl + '/home/credentials/fake%2Fid'));
  assert.match(email.text, /Reconnect: open the link and click Reconnect/);
  assert.equal(telegram.health, 'failing');

  const acknowledged = { ...failed, telegramHealth: telegram.health };
  const stillFailing = prepareState({
    ...failure, status: 'error', httpStatus: null, message: 'No usable probe response.',
  }, acknowledged, both);
  assert.equal(stillFailing.status, 'error');
  assert.equal(pendingAlert(stillFailing, 'telegram', baseUrl), null);
  const retried = pendingAlert(stillFailing, 'email', baseUrl);
  assert.equal(retried.health, 'failing');
  assert.doesNotMatch(retried.text, /click Reconnect/);
  const recovered = prepareState(observation, { ...stillFailing, emailHealth: retried.health }, both);
  for (const channel of both) {
    assert.match(pendingAlert(recovered, channel, baseUrl).text, /Credential recovered/);
  }
});

test('recovery after an undelivered incident does not send an orphan recovery alert', () => {
  const baseline = prepareState(observation, {}, both);
  const failed = prepareState(failure, baseline, both);
  const recovered = prepareState(observation, { ...failed, telegramHealth: 'failing' }, both);
  assert.equal(pendingAlert(recovered, 'email', baseUrl), null);
  assert.equal(pendingAlert(recovered, 'telegram', baseUrl).health, 'ok');
});

test('monitor-only observations and previously unconfigured channels use the latest known health', () => {
  const baseline = prepareState(observation, {}, []);
  assert.equal(baseline.emailHealth, null);
  const failureAtSetup = prepareState(failure, baseline, ['email']);
  assert.equal(pendingAlert(failureAtSetup, 'email', baseUrl).health, 'failing');
  const noChange = prepareState(observation, baseline, ['email']);
  assert.equal(pendingAlert(noChange, 'email', baseUrl), null);
});

test('a late older check cannot replace an already saved newer observation', () => {
  const previous = { ...failure, checkedAt: '2026-11-01T12:30:00Z', telegramHealth: 'failing' };
  assert.equal(prepareState(observation, previous, both), null);
  const fresh = prepareState({ ...observation, checkedAt: '2026-11-01T13:00:00Z' }, previous, both);
  assert.equal(pendingAlert(fresh, 'telegram', baseUrl).health, 'ok');
});

test('Telegram keeps a long editor link clickable within its visible message limit', () => {
  const longBase = baseUrl + '/prefix&segment'.repeat(350);
  const row = { ...failure, type: 'a'.repeat(4300), telegramHealth: 'ok' };
  const { text } = pendingAlert(row, 'telegram', longBase);
  assert.ok(text.includes('<a href="' + longBase.replaceAll('&', '&amp;') + '/home/credentials/fake%2Fid">'));
  assert.ok(text.replace(/<[^>]*>/g, '').length < 4096);
  assert.match(text, /Reconnect/);
});

test('generated branches persist every result and acknowledge only the successful transport', () => {
  const options = {
    index: 1, normalizeName: 'Normalized 1', position: [400, 200], tableId: 'fake-table',
    baseUrl: baseUrl + '/', telegramCredentialId: 'fake-telegram', telegramChatId: 'fake-chat',
    smtpCredentialId: 'fake-smtp', emailFrom: 'from@example.invalid', emailTo: 'to@example.invalid',
  };
  const { entry, nodes, connections } = buildStateNodes(options);
  const one = key => nodes.find(n => n.id === 'state-1-' + key);
  const main = name => connections[name].main;
  assert.equal(entry, one('read').name);
  assert.equal(one('read').alwaysOutputData, true);
  assert.deepEqual(one('read').parameters.filters.conditions.map(c => c.keyName), ['credentialId', 'type']);
  assert.equal(one('save').parameters.operation, 'upsert');
  assert.deepEqual(main(one('save').name)[0].map(link => link.node),
    [one('telegram-edge').name, one('email-edge').name]);

  const outputs = { [options.normalizeName]: failure };
  const exec = (node, input) => runInNewContext('(function () {' + node.parameters.jsCode + '})()', {
    $: name => ({ first: () => ({ json: outputs[name] }) }),
    $input: { first: () => ({ json: input }) },
  });
  outputs[one('prepare').name] = exec(one('prepare'), observation)[0].json;
  for (const channel of both) {
    const edge = one(channel + '-edge');
    const alert = exec(edge, {})[0].json;
    assert.equal(alert.health, 'failing');
    assert.ok(alert.text.includes(baseUrl + '/home/credentials/fake%2Fid'));
    const send = one(channel + '-send');
    const ack = one(channel + '-ack');
    assert.deepEqual(send.credentials, channel === 'telegram'
      ? { telegramApi: { id: 'fake-telegram', name: '' } }
      : { smtp: { id: 'fake-smtp', name: '' } });
    assert.deepEqual(main(send.name), [[{ node: ack.name, type: 'main', index: 0 }], []]);
    assert.equal(send.onError, 'continueErrorOutput');
    assert.equal(ack.parameters.operation, 'update');
    assert.deepEqual(Object.keys(ack.parameters.columns.value), [channel + 'Health']);
    assert.ok(ack.parameters.filters.conditions.some(filter => filter.keyName === 'checkedAt'));
  }

  const monitor = buildStateNodes({
    index: 2, normalizeName: 'Normalized 2', position: [400, 600], tableId: 'fake-table',
  });
  assert.equal(monitor.nodes.length, 3);
  assert.equal(monitor.nodes.at(-1).parameters.operation, 'upsert');
});
