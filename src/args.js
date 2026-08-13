import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs as parseNodeArgs } from 'node:util';

const textOptions = [
  'out', 'report', 'template', 'probes', 'base-url', 'table-id', 'interval-hours',
  'telegram-credential-id', 'telegram-chat-id', 'smtp-credential-id', 'email-from', 'email-to',
];

export function parseArgs(argv) {
  const options = Object.fromEntries(textOptions.map(key => [key, { type: 'string' }]));
  options.help = { type: 'boolean', short: 'h' };
  options['from-api'] = { type: 'boolean' };
  // Telegram group chat IDs start with a minus; util.parseArgs otherwise treats them as options.
  const tokens = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--telegram-chat-id' && /^-\d+$/.test(argv[i + 1])) {
      tokens.push('--telegram-chat-id=' + argv[++i]);
    } else {
      tokens.push(argv[i]);
    }
  }
  let parsed;
  try {
    parsed = parseNodeArgs({ args: tokens, allowPositionals: true, options });
  } catch {
    throw new Error('Unknown option or missing option value. Run --help for usage.');
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const [command, folder] = positionals;
  if (command === 'check-import') {
    if (positionals.length !== 3 || Object.keys(values).length > 0) {
      throw new Error('Usage: check-import EXPECTED.json SAVED.json');
    }
    return { command, expected: positionals[1], saved: positionals[2] };
  }
  if (command !== 'generate') throw new Error('Expected generate or check-import. Run --help for usage.');
  const fromApi = values['from-api'] ?? false;
  if (positionals.length > 2 || fromApi === Boolean(folder)) {
    throw new Error('Provide exactly one workflow folder or --from-api.');
  }
  const args = { help: false, fromApi, folder, out: 'canary.json', intervalHours: 1 };
  for (const key of textOptions) {
    if (values[key] === undefined) continue;
    if (!values[key].trim()) throw new Error(`--${key} needs a value.`);
    const name = key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    args[name] = values[key];
  }
  const hours = Number(args.intervalHours);
  if (!/^\d+$/.test(String(args.intervalHours)) || hours < 1 || hours > 23) {
    throw new Error('--interval-hours must be a whole number from 1 to 23.');
  }
  args.intervalHours = hours;
  return args;
}

// Only single-line values are needed for instance URLs, API keys, and generator options.
// Parse .env as data so quoted values are literal and the shell is never invoked.
export async function readEnvironment(cwd = process.cwd(), env = process.env) {
  let contents;
  try {
    contents = await readFile(path.join(cwd, '.env'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ...env };
    throw new Error('Could not read .env.');
  }
  const settings = Object.create(null);
  for (const [index, raw] of contents.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([a-zA-Z_][a-zA-Z_0-9]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^#'"]*?))\s*(?:#.*)?$/.exec(line);
    if (!match) throw new Error(`Invalid .env assignment on line ${index + 1}. Use a single-line KEY=value.`);
    settings[match[1]] = match[2] ?? match[3] ?? match[4].trim();
  }
  return { ...settings, ...env };
}
