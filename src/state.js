const columns = {
  credentialId: 'string', name: 'string', type: 'string', status: 'string',
  httpStatus: 'number', message: 'string', checkedAt: 'string',
  telegramHealth: 'string', emailHealth: 'string',
};

export const automaticTableId = '={{ $("Open state table").first().json.id }}';

export function createStateTableNode() {
  return {
    name: 'Open state table', id: 'canary-state-table', type: 'n8n-nodes-base.dataTable',
    typeVersion: 1.1, position: [-230, 0],
    parameters: {
      resource: 'table', operation: 'create', tableName: 'Credential canary state',
      columns: { column: Object.entries(columns).map(([name, type]) => ({ name, type })) },
      options: { createIfNotExists: true },
    },
  };
}

// These two functions also run verbatim in standalone n8n Code nodes.
export function prepareState(observation, previous, channels) {
  // An earlier probe can reach the table after a newer execution has already saved its result.
  if (Date.parse(previous.checkedAt) > Date.parse(observation.checkedAt)) return null;
  const healthOf = status => {
    if (status === 'ok') return 'ok';
    if (status === 'auth_error' || status === 'error') return 'failing';
    return null;
  };
  const baseline = healthOf(previous.status) ?? healthOf(observation.status);
  function lastDelivered(channel) {
    if (!channels.includes(channel)) return null;
    const health = previous[channel + 'Health'];
    return health === 'ok' || health === 'failing' ? health : baseline;
  }
  return {
    credentialId: observation.credentialId, name: observation.name, type: observation.type,
    status: observation.status, httpStatus: observation.httpStatus,
    message: observation.message, checkedAt: observation.checkedAt,
    telegramHealth: lastDelivered('telegram'), emailHealth: lastDelivered('email'),
  };
}

export function pendingAlert(row, channel, baseUrl) {
  const health = row.status === 'ok' ? 'ok' : 'failing';
  if (row[channel + 'Health'] === health) return null;
  const name = String(row.name).replace(/[\r\n\t]+/g, ' ').slice(0, 180);
  const link = baseUrl + '/home/credentials/' + encodeURIComponent(row.credentialId);
  const http = row.httpStatus == null ? '' : ' (HTTP ' + row.httpStatus + ')';
  const subject = (health === 'ok' ? 'Credential recovered: ' : 'Credential failing: ') + name;
  let action = 'Check the provider status and the permissions on this credential.';
  if (row.status === 'auth_error') action = 'Reconnect: open the link and click Reconnect.';
  if (health === 'ok') action = 'The probe succeeded again. No action needed.';
  const displayType = row.type.length > 180 ? row.type.slice(0, 179) + '…' : row.type;
  const lines = [subject, displayType + ' - ' + row.status + http, row.message, link, action];
  let text = lines.join('\n');
  // Telegram's node defaults to Markdown, so explicitly send escaped plain text in HTML mode.
  if (channel === 'telegram') {
    const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const html = lines.map(escape);
    // Bot API's limit is 4096 displayed characters, after parsing HTML entities.
    if (text.length > 4096) {
      html[3] = '<a href="' + escape(link).replaceAll('"', '&quot;') + '">Open credential</a>';
    }
    text = html.join('\n');
  }
  return { subject, text, health };
}

function mappedColumns(values) {
  const schema = Object.keys(values).map(id => ({
    id, displayName: id, required: false, defaultMatch: false,
    display: true, type: columns[id], canBeUsedToMatch: true,
  }));
  return { mappingMode: 'defineBelow', value: values, schema, matchingColumns: [] };
}

export function buildStateNodes({
  index, normalizeName, position: [x, y], tableId, baseUrl,
  telegramCredentialId, telegramChatId, smtpCredentialId, emailFrom, emailTo,
}) {
  const channels = [];
  if (telegramCredentialId) channels.push('telegram');
  if (smtpCredentialId) channels.push('email');
  const nodes = [];
  const connections = {};

  function add(key, label, type, typeVersion, dx, dy, parameters, settings = {}) {
    const name = label + ' ' + index;
    nodes.push({
      name, id: 'state-' + index + '-' + key, type: 'n8n-nodes-base.' + type,
      typeVersion, position: [x + dx, y + dy], parameters, ...settings,
    });
    return name;
  }
  function connect(from, to) {
    connections[from] ??= { main: [[]] };
    connections[from].main[0].push({ node: to, type: 'main', index: 0 });
  }
  function first(name) {
    return '$(' + JSON.stringify(name) + ').first().json';
  }
  function expr(statement) {
    return '={{ ' + statement + ' }}';
  }
  const condition = (keyName, value) => ({ keyName, condition: 'eq', keyValue: expr(value) });
  const identity = ['credentialId', 'type'].map(key => condition(key, first(normalizeName) + '.' + key));
  function table(operation, conditions = identity) {
    return {
      resource: 'row', operation, dataTableId: { __rl: true, mode: 'id', value: tableId },
      matchType: 'allConditions', filters: { conditions },
    };
  }

  const entry = add('read', 'Read prior state', 'dataTable', 1.1, 0, 0,
    { ...table('get'), returnAll: false, limit: 1 }, { alwaysOutputData: true });
  const prepare = add('prepare', 'Compare health', 'code', 2, 220, 0, {
    jsCode: prepareState.toString() + '\nconst row = prepareState(' + first(normalizeName)
      + ', $input.first().json, ' + JSON.stringify(channels) + ');\nreturn row ? [{ json: row }] : [];',
  });
  const values = Object.fromEntries(Object.keys(columns).map(key => [key, expr('$json.' + key)]));
  const save = add('save', 'Save observation', 'dataTable', 1.1, 440, 0,
    { ...table('upsert'), columns: mappedColumns(values) });
  connect(entry, prepare);
  connect(prepare, save);

  for (const channel of channels) {
    const telegram = channel === 'telegram';
    const label = telegram ? 'Telegram' : 'Email';
    const dy = channels.length === 1 ? 0 : (telegram ? -115 : 115);
    const gate = add(channel + '-edge', label + ' transition', 'code', 2, 660, dy, {
      jsCode: pendingAlert.toString() + '\nconst alert = pendingAlert(' + first(prepare) + ', '
        + JSON.stringify(channel) + ', ' + JSON.stringify(baseUrl.replace(/\/+$/, ''))
        + ');\nreturn alert ? [{ json: alert }] : [];',
    });
    const parameters = telegram ? {
      resource: 'message', operation: 'sendMessage', chatId: telegramChatId, text: expr('$json.text'),
      additionalFields: { parse_mode: 'HTML', appendAttribution: false, disable_web_page_preview: true },
    } : {
      resource: 'email', operation: 'send', fromEmail: emailFrom, toEmail: emailTo,
      emailFormat: 'text', subject: expr('$json.subject'), text: expr('$json.text'),
      options: { appendAttribution: false },
    };
    // n8n resolves a valid ID to its display name during import. An empty name prevents
    // its server-side name fallback from binding a stale ID to a different transport.
    const credentials = telegram
      ? { telegramApi: { id: telegramCredentialId, name: '' } }
      : { smtp: { id: smtpCredentialId, name: '' } };
    const send = add(channel + '-send', 'Send ' + label, telegram ? 'telegram' : 'emailSend',
      telegram ? 1.2 : 2.1, 880, dy, parameters, {
        credentials, onError: 'continueErrorOutput', retryOnFail: false,
      });
    // Successful delivery advances only this channel. A failed send leaves its edge pending.
    // Guard against a late acknowledgment overwriting one from a newer observation.
    const ack = add(channel + '-ack', 'Record ' + label + ' delivery', 'dataTable', 1.1, 1100, dy, {
      ...table('update', [...identity, condition('checkedAt', first(prepare) + '.checkedAt')]),
      columns: mappedColumns({ [channel + 'Health']: expr(first(gate) + '.health') }),
    });
    connect(save, gate);
    connect(gate, send);
    connect(send, ack);
    connections[send].main.push([]);
  }
  return { nodes, connections, entry };
}
