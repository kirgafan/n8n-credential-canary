// The generator embeds this function verbatim in an n8n Code node.
export function classifyProbe(credential, probe, response, checkedAt = new Date().toISOString()) {
  const error = response?.error;
  const rawStatus = response?.statusCode ?? error?.httpCode ?? error?.statusCode ??
    error?.status ?? error?.response?.status;
  const scalarStatus = typeof rawStatus === 'number' || typeof rawStatus === 'string';
  const httpStatus = scalarStatus && /^[1-5]\d\d$/.test(rawStatus) ? Number(rawStatus) : null;
  const result = (status, message) => ({
    credentialId: credential.id, name: credential.name, type: credential.type,
    status, httpStatus, message, checkedAt,
  });
  // The editor's text format returns `data`; earlier full JSON exports return `body`.
  let body = response?.data ?? response?.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }

  // The OAuth exchange can fail before the provider endpoint receives a request.
  const oauthError = error?.body?.error ?? error?.cause?.body?.error ??
    error?.response?.data?.error ?? body?.error;
  const errorText = typeof error === 'string' ? error : error?.message;
  const reconnectMessages = [
    'OAuth credentials not connected',
    'Unable to sign without access token',
    'OAuth access token expired and no refresh token is available. Please reconnect the credentials.',
  ];
  if (typeof errorText === 'string' && (reconnectMessages.includes(errorText) ||
      /^The credential .+ needs to be reconnected\.$/s.test(errorText))) {
    return result('auth_error', 'Reconnect the credential in n8n.');
  }
  const grantRejected = ['invalid_grant', 'invalid_client', 'invalid_token'].includes(oauthError) ||
    (typeof errorText === 'string' && (
      /\b(?:invalid_grant|invalid_client|invalid_token)\b/i.test(errorText) ||
      /^The provided authorization grant.*refresh token/i.test(errorText)
    ));
  if (httpStatus === 401 || grantRejected) {
    return result('auth_error', 'Provider rejected the credentials.');
  }
  if (httpStatus === 403) return result('error', 'Access denied. Check permissions, policy, and quota.');
  if (httpStatus === 429) return result('error', 'Provider rate limit reached.');
  if (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300)) {
    return result('error', 'Provider returned an unsuccessful HTTP status.');
  }
  if (error != null || httpStatus === null) return result('error', 'No usable probe response.');

  if (!body || typeof body !== 'object') return result('error', 'Expected a JSON response.');

  const rule = probe.bodyRule;
  if (!rule) return result('ok', 'Probe succeeded.');
  const value = body[rule.field];
  let matches = value === rule.equals;
  if (rule.type === 'array') matches = Array.isArray(value);
  if (rule.type === 'string') matches = typeof value === 'string' && value.trim().length > 0;
  if (Object.hasOwn(body, rule.field) && matches) return result('ok', 'Probe succeeded.');
  if (rule.authErrors?.includes(body[rule.errorField])) return result('auth_error', 'Provider rejected the credentials.');
  return result('error', 'Provider response failed the configured check.');
}
