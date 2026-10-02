import { createServer } from 'node:http';
import { createServer as createSmtp } from 'node:net';
import { bodyMarker, botMarker, mockUrl, smtpPort, tokenMarker } from './fixture.mjs';
import { createRenewalProvider } from './renewal.mjs';

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

// The SMTP server accepts a single plain-text DATA part and rejects the first delivery.
// Nodemailer opens a new connection on the next pending alert.
function smtpSession(socket, capture) {
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  socket.write('220 localhost fixture SMTP\r\n');
  let buffer = '';
  let data = null;
  function receive(line) {
    if (data !== null) {
      if (line !== '.') {
        data.push(line.startsWith('..') ? line.slice(1) : line);
        return;
      }
      capture.emailAttempts++;
      if (capture.emailAttempts === 1) {
        socket.write('451 4.3.0 simulated temporary failure\r\n');
      } else {
        capture.emails.push(data.join('\r\n'));
        socket.write('250 2.0.0 accepted\r\n');
      }
      data = null;
      return;
    }
    const command = line.split(' ', 1)[0].toUpperCase();
    if (command === 'DATA') {
      data = [];
      socket.write('354 end with a single dot\r\n');
    } else if (command === 'QUIT') {
      socket.end('221 bye\r\n');
    } else if (['EHLO', 'HELO', 'MAIL', 'RCPT', 'RSET'].includes(command)) {
      socket.write('250 localhost\r\n');
    } else {
      socket.write('500 unsupported fixture command\r\n');
    }
  }
  socket.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      receive(line);
    }
  });
}

export async function startCaptures() {
  const renewal = createRenewalProvider();
  const capture = { calls: 0, signed: 0, unexpected: 0, telegramAttempts: 0, telegram: [], emailAttempts: 0, emails: [] };
  const replies = [
    [200, { ok: true }], [200, { ok: false, error: 'invalid_auth' }],
    [200, { ok: false, error: 'invalid_auth' }], [429, 'Throttled.'],
    [200, { ok: true }], [200, { ok: true }],
    [200, { ok: false, error: 'invalid_auth' }], [200, { ok: false, error: 'invalid_auth' }], [200, { ok: true }],
  ];
  const http = createServer(async (req, res) => {
    function reply(status, json) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    }
    if (await renewal.handle(req, reply)) return;
    if (req.method === 'POST' && req.url === '/api/auth.test') {
      if (req.headers.authorization === 'Bearer ' + tokenMarker) capture.signed++;
      const [status, body] = replies[capture.calls++] ?? [500, {}];
      if (typeof body === 'string') {
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.end(body + ' ' + bodyMarker);
      } else {
        reply(status, { ...body, fixture: bodyMarker });
      }
    } else if (req.method === 'POST' && req.url === '/bot' + botMarker + '/sendMessage') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const params = req.headers['content-type']?.includes('application/json')
        ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      if (++capture.telegramAttempts === 3) {
        reply(503, { ok: false, error_code: 503, description: 'Temporary fixture failure' });
        return;
      }
      capture.telegram.push(params);
      reply(200, { ok: true, result: { message_id: capture.telegram.length } });
    } else {
      capture.unexpected++;
      reply(404, {});
    }
  });
  const smtp = createSmtp(socket => smtpSession(socket, capture));
  await listen(http, Number(new URL(mockUrl).port));
  await listen(smtp, smtpPort);
  return { capture, renewal, close() { http.close(); smtp.close(); } };
}
