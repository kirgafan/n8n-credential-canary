import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { classifyProbe } from '../src/classify.js';

const probes = JSON.parse(await readFile(new URL('../config/probes.json', import.meta.url), 'utf8'));
const credential = { id: 'fake-slack-1', name: 'Example Slack', type: 'slackOAuth2Api' };
const checkedAt = '2026-01-01T00:00:00.000Z';
const check = (response, probe = probes.slackOAuth2Api) => classifyProbe(credential, probe, response, checkedAt);

test('maps the four exported n8n types to their verified service origins and methods', () => {
  const expected = {
    gmailOAuth2: ['GET', 'https://gmail.googleapis.com', '/gmail/v1/users/me/profile'],
    microsoftOutlookOAuth2Api: ['GET', 'https://graph.microsoft.com', '/v1.0/me/mailFolders/inbox'],
    hubspotOAuth2Api: ['GET', 'https://api.hubapi.com', '/crm/v3/objects/contacts'],
    slackOAuth2Api: ['POST', 'https://slack.com', '/api/auth.test'],
  };
  for (const [type, fields] of Object.entries(expected)) {
    const { method, url } = probes[type];
    const { origin, pathname } = new URL(url);
    assert.deepEqual([method, origin, pathname], fields);
  }
  assert.equal(new URL(probes.hubspotOAuth2Api.url).searchParams.get('limit'), '1');
  assert.equal(Object.hasOwn(probes, 'unlistedFakeOAuth2Api'), false);
});

test('only the seven summary fields survive even when a response has headers and identity data', () => {
  assert.deepEqual(check({
    statusCode: 200,
    headers: { authorization: 'private test marker' },
    body: { ok: true, user: 'private test marker' },
  }), { credentialId: credential.id, name: credential.name, type: credential.type,
    status: 'ok', httpStatus: 200, message: 'Probe succeeded.', checkedAt });
});

test('accepts Slack JSON strings and requires a literal boolean true', () => {
  assert.equal(check({ statusCode: '200', body: '{"ok":true}' }).status, 'ok');
  for (const body of [{}, { ok: 'true' }, null, '<html>sign in</html>']) {
    assert.equal(check({ statusCode: 200, body }).status, 'error');
  }
});

test('Slack HTTP 200 distinguishes bad tokens from outages and unfamiliar errors', () => {
  const withCode = (error) => check({ statusCode: 200, body: { ok: false, error } });
  for (const code of ['invalid_auth', 'account_inactive', 'not_authed', 'token_expired', 'token_revoked']) {
    assert.equal(withCode(code).status, 'auth_error');
    assert.equal(withCode(code).httpStatus, 200);
  }
  for (const code of ['service_unavailable', 'ratelimited', 'internal_error', 'private test marker']) {
    const result = withCode(code);
    assert.equal(result.status, 'error');
    assert.equal(result.message, 'Provider response failed the configured check.');
  }
});

test('HTTP status and transport failures take precedence over a successful Slack body', () => {
  for (const statusCode of [301, 403, 429, 502]) {
    const result = check({ statusCode, body: { ok: true } });
    assert.equal(result.status, 'error');
    assert.equal(result.httpStatus, statusCode);
  }
  assert.equal(check({ statusCode: 401, body: { ok: true } }).status, 'auth_error');
  const failure = check({ error: { message: 'private test marker', code: 'ETIMEDOUT' } });
  assert.equal(failure.status, 'error');
  assert.equal(failure.httpStatus, null);
  assert.equal(failure.message, 'No usable probe response.');
  assert.equal(check({ error: { httpCode: '401', message: 'private test marker' } }).status, 'auth_error');
});

test('refresh failure before the probe can report a credential error without a fabricated HTTP status', () => {
  for (const error of [
    { body: { error: 'invalid_grant', error_description: 'private test marker' } },
    { message: 'OAuth request failed with invalid_grant (private test marker)' },
    'The provided authorization grant or refresh token is invalid, expired or revoked.',
  ]) {
    const result = check({ error });
    assert.equal(result.status, 'auth_error');
    assert.equal(result.httpStatus, null);
    assert.equal(result.message, 'Provider rejected the credentials.');
  }
});

test('a successful read leaves no record of contact data and accepts empty results', () => {
  const result = check({ statusCode: 200, body: { results: [] } }, probes.hubspotOAuth2Api);
  assert.equal(result.status, 'ok');
  const badResponse = check({ statusCode: 200, body: '<html>private test marker</html>' }, probes.gmailOAuth2);
  assert.equal(badResponse.status, 'error');
  assert.equal(badResponse.message, 'Expected a JSON response.');
});

test('bundled probes reject empty or unrelated HTTP 200 JSON instead of reporting a recovery', () => {
  const valid = {
    gmailOAuth2: { historyId: '12' },
    microsoftOutlookOAuth2Api: { id: 'example-folder' },
    hubspotOAuth2Api: { results: [] },
    slackOAuth2Api: { ok: true },
  };
  for (const [type, probe] of Object.entries(probes)) {
    assert.equal(check({ statusCode: 200, body: JSON.stringify(valid[type]) }, probe).status, 'ok');
    for (const body of [{}, [], 'null', '', { error: { message: 'unrelated provider message' } }]) {
      const result = check({ statusCode: 200, body }, probe);
      assert.equal(result.status, 'error', type);
      assert.equal(result.httpStatus, 200);
      assert.doesNotMatch(result.message, /unrelated provider/);
    }
  }
});

test('full text responses retain the real status for a login page, a rate limit, and an OAuth rejection', () => {
  for (const [statusCode, data, status] of [
    [200, '<html>sign in</html>', 'error'],
    [200, '{"ok":true}', 'ok'],
    [200, '{"ok":false,"error":"invalid_auth"}', 'auth_error'],
    [400, '{"error":"invalid_grant"}', 'auth_error'],
    [401, '', 'auth_error'],
    [429, 'rate limit', 'error'],
  ]) {
    const result = check({ statusCode, data });
    assert.equal(result.httpStatus, statusCode);
    assert.equal(result.status, status);
  }
});

test('classifies n8n reconnect errors even when the OAuth layer has removed the provider code', () => {
  for (const message of [
    'OAuth credentials not connected', 'The credential "Example Slack" needs to be reconnected.',
    'Unable to sign without access token',
    'OAuth access token expired and no refresh token is available. Please reconnect the credentials.',
  ]) {
    const result = check({ error: { message } });
    assert.equal(result.status, 'auth_error');
    assert.equal(result.message, 'Reconnect the credential in n8n.');
  }
});

test('the exported function also runs in isolation when embedded in a Code node', () => {
  const result = runInNewContext('(' + classifyProbe.toString() + ')(credential, probe, response)', {
    credential, probe: probes.slackOAuth2Api, response: { statusCode: 200, body: { ok: true } },
  });
  assert.equal(result.status, 'ok');
  assert.equal(new Date(result.checkedAt).toISOString(), result.checkedAt);
});
