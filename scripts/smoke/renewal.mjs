import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const reference = { id: 'fake-smoke-renewal', name: 'Fixture rotating grant', type: 'oAuth2Api' };
const accessToken = generation => 'synthetic-renewal-access-' + generation;
const refreshToken = generation => 'synthetic-renewal-refresh-' + generation;

export function renewalCredential(origin) {
  return { ...reference, data: {
    grantType: 'authorizationCode', authentication: 'body', scope: '',
    clientId: 'fake-renewal-client', clientSecret: 'invented-secret',
    authUrl: origin + '/renewal/authorize', accessTokenUrl: origin + '/renewal/token',
    oauthTokenData: { token_type: 'Bearer', access_token: accessToken(0), refresh_token: refreshToken(0) },
  } };
}

export function buildRenewalWorkflow(generateCanary, template, origin) {
  const { workflow } = generateCanary({
    template, tableId: 'fake-unused-renewal-table', credentials: [reference], probes: { oAuth2Api: {
      method: 'GET', url: 'https://provider.example.invalid/profile', bodyRule: { field: 'ok', equals: true },
    } },
  });
  const [trigger, probe, normalize] = workflow.nodes;
  // Reuse the generated probe and classifier. The webhook returns just the sanitized observation.
  Object.assign(trigger, {
    type: 'n8n-nodes-base.webhook', typeVersion: 2, webhookId: randomUUID(),
    parameters: { path: 'check-renewal', httpMethod: 'POST', responseMode: 'lastNode', responseData: 'firstEntryJson' },
  });
  probe.parameters.url = origin + '/renewal/probe';
  return {
    id: 'OfflineOAuthRenewal', name: 'Check synthetic OAuth rotation', active: false, settings: workflow.settings,
    nodes: [trigger, probe, normalize],
    connections: { [trigger.name]: workflow.connections[trigger.name], [probe.name]: workflow.connections[probe.name] },
  };
}

export function createRenewalProvider() {
  let issued = 0;
  let required = 0;
  let revoked = false;
  const events = [];

  async function handle(req, reply) {
    if (req.method === 'GET' && req.url === '/renewal/probe') {
      if (req.headers.authorization !== 'Bearer ' + accessToken(issued)) {
        events.push('unknown access token');
        reply(401, { error: 'invalid_token' });
      } else if (revoked || issued < required) {
        events.push('expired');
        reply(401, { error: 'invalid_token' });
      } else {
        events.push('accepted');
        reply(200, { ok: true, privateField: 'synthetic-renewal-body' });
      }
      return true;
    }
    if (req.method !== 'POST' || req.url !== '/renewal/token') return false;
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    if (form.get('grant_type') !== 'refresh_token' || form.get('refresh_token') !== refreshToken(issued)) {
      events.push('wrong refresh grant');
      reply(400, { error: 'invalid_grant' });
    } else if (revoked) {
      events.push('revoked');
      reply(400, { error: 'invalid_grant' });
    } else {
      issued++;
      events.push('rotated');
      reply(200, { token_type: 'Bearer', access_token: accessToken(issued), refresh_token: refreshToken(issued) });
    }
    return true;
  }

  async function verify(call) {
    const cases = [
      { generation: 0, sequence: ['accepted'] },
      { generation: 1, sequence: ['expired', 'rotated', 'accepted'] },
      { generation: 2, sequence: ['expired', 'rotated', 'accepted'] },
      { generation: 2, revoke: true, sequence: ['expired', 'revoked'] },
    ];
    for (const scenario of cases) {
      required = scenario.generation;
      revoked = Boolean(scenario.revoke);
      events.length = 0;
      const response = await call('check-renewal');
      assert.ok(response.ok, 'OAuth fixture workflow responded');
      const record = await response.json();
      assert.deepEqual(events, scenario.sequence, 'provider calls match the expected renewal sequence');
      assert.ok(record.credentialId === reference.id && record.type === reference.type, 'observed the configured credential');
      assert.ok(record.status === (revoked ? 'auth_error' : 'ok'), 'observed the correct health of the grant');
      assert.ok(revoked || record.httpStatus === 200, 'successful probe retained its HTTP status');
      const messages = revoked
        ? ['Provider rejected the credentials.', 'Reconnect the credential in n8n.']
        : ['Probe succeeded.'];
      assert.ok(messages.includes(record.message), 'probe returned only its fixed status message');
      assert.ok(!JSON.stringify(record).includes('synthetic-renewal-'), 'no test token or body marker reached the summary');
    }
    console.log('Verified cached OAuth access, two rotated refresh grants, and revocation.');
  }

  return { handle, verify };
}
