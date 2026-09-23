#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, readEnvironment } from '../src/args.js';
import { checkImport } from '../src/check-import.js';
import { generateCanary } from '../src/generate.js';
import { extractCredentials, isInventory, readApiWorkflows, readFolderWorkflows, WORKFLOW_MARKER } from '../src/inputs.js';

const help = `n8n-credential-canary generate <folder> [--out canary.json]
n8n-credential-canary generate --from-api [--out canary.json]
n8n-credential-canary check-import EXPECTED.json SAVED.json

Read n8n workflow exports recursively, or set N8N_URL and N8N_API_KEY for API input.
Environment variables can also be set in .env in the working directory.
Use check-import to compare the generated canary with a saved export from n8n.

  --out FILE                   Write the importable workflow (default canary.json)
  --report FILE                Also write a JSON inventory
  --base-url URL               n8n editor URL for alerts (defaults to N8N_URL or localhost:5678)
  --table-id ID                Use an existing Data Table (CANARY_TABLE_ID).
                               Default: create or reuse "Credential canary state" on first run.
  --interval-hours HOURS       Probe every 1-23 hours (default 1)
  --template FILE              Use a compatible local n8n template export
  --probes FILE                Override the bundled JSON probe map
  --telegram-credential-id ID   Telegram credential ID (TELEGRAM_CREDENTIAL_ID)
  --telegram-chat-id ID         Telegram destination (TELEGRAM_CHAT_ID)
  --smtp-credential-id ID       SMTP credential ID (SMTP_CREDENTIAL_ID)
  --email-from ADDRESS         Alert sender (EMAIL_FROM)
  --email-to ADDRESS           Alert recipient (EMAIL_TO)
  -h, --help                   Show this help`;

async function readJson(file, label) {
  const content = await readFile(file, 'utf8');
  try {
    return JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Invalid JSON in ' + label + '.');
  }
}

// Preserve exports and unrelated files, including when an output sits in the input folder.
async function destination(file, kind) {
  const absolute = path.resolve(file);
  await mkdir(path.dirname(absolute), { recursive: true });
  const target = path.join(await realpath(path.dirname(absolute)), path.basename(absolute));
  const stat = await lstat(target, { bigint: true }).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (stat?.isFile()) {
    const old = await readJson(target, 'existing ' + kind + ' destination');
    const recognized = kind === 'workflow'
      ? Array.isArray(old?.nodes) && old.nodes.some(node => node?.notes === WORKFLOW_MARKER)
      : isInventory(old);
    if (recognized) return { target, previousVersion: stat };
  }
  if (stat) throw new Error('Existing ' + kind + ' destination is not a generated ' + kind + '. Choose another output path.');
  return { target, previousVersion: null };
}

async function createOutput(temp, target) {
  try {
    await link(temp, target);
  } catch (error) {
    // Some Windows volumes and sandbox policies do not support hard links.
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EACCES'].includes(error.code)) throw error;
    await copyFile(temp, target, constants.COPYFILE_EXCL);
  }
}

function sameFileVersion(current, previous) {
  return current && current.dev === previous.dev && current.ino === previous.ino &&
    current.mtimeNs === previous.mtimeNs && current.size === previous.size;
}

async function restoreReport(report) {
  const current = await lstat(report.target, { bigint: true }).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  // Another invocation may have published a newer inventory while the workflow write failed.
  if (!sameFileVersion(current, report.version)) return;
  if (report.backup) {
    const previous = report.backup;
    report.backup = null; // Keep the backup if restoring it also fails.
    try {
      await rename(previous, report.target);
    } catch {
      throw new Error('Could not restore the previous inventory. Its backup is at ' + previous);
    }
  } else {
    await rm(report.target);
  }
}

async function writeOutputs(outputs) {
  const staged = [];
  let publishedReport;
  try {
    for (const [index, { target, previousVersion, value }] of outputs.entries()) {
      const temp = path.join(path.dirname(target), '.canary-' + randomUUID() + '.tmp');
      const item = { temp, target, previousVersion };
      staged.push(item);
      await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      if (index < outputs.length - 1 && previousVersion) {
        item.backup = temp + '.previous';
        await copyFile(target, item.backup, constants.COPYFILE_EXCL);
      }
    }
    for (const [index, item] of staged.entries()) {
      if (item.previousVersion) {
        if (!sameFileVersion(await lstat(item.target, { bigint: true }), item.previousVersion)) {
          throw new Error('An output changed during generation. Check the destination and rerun.');
        }
        await rename(item.temp, item.target);
      } else {
        await createOutput(item.temp, item.target);
      }
      if (index < staged.length - 1) {
        item.version = await lstat(item.target, { bigint: true });
        publishedReport = item;
      }
    }
  } catch (error) {
    if (publishedReport) await restoreReport(publishedReport);
    throw error;
  } finally {
    const cleanup = staged.flatMap(({ temp, backup }) => backup ? [temp, backup] : [temp]);
    await Promise.all(cleanup.map(file => rm(file, { force: true })));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(help);
    return;
  }
  if (args.command === 'check-import') {
    const [expectedPath, savedPath] = await Promise.all([realpath(args.expected), realpath(args.saved)]);
    if (!path.relative(expectedPath, savedPath)) {
      throw new Error('Both paths point to the same file. Export a separate saved copy from n8n and check it against the generated workflow.');
    }
    const [expected, saved] = await Promise.all([
      readJson(expectedPath, 'expected workflow'), readJson(savedPath, 'saved workflow'),
    ]);
    const problems = checkImport(expected, saved);
    if (problems.length) {
      console.error('Import check failed.');
      for (const problem of problems) console.error('- %s', problem);
      process.exitCode = 1;
    } else {
      console.log('Import check passed for execution history, connections, credential and table bindings, and node settings.');
    }
    return;
  }
  const env = await readEnvironment();
  const templateFile = args.template ?? fileURLToPath(new URL('../templates/probe.n8n.json', import.meta.url));
  const probesFile = args.probes ?? fileURLToPath(new URL('../config/probes.json', import.meta.url));
  const workflowDest = await destination(args.out, 'workflow');
  const reportDest = args.report ? await destination(args.report, 'report') : null;
  const outputPaths = [workflowDest.target, ...(reportDest ? [reportDest.target] : [])];
  if (reportDest && !path.relative(workflowDest.target, reportDest.target)) {
    throw new Error('--out and --report must be different files.');
  }
  const [templatePath, probesPath] = await Promise.all([realpath(templateFile), realpath(probesFile)]);
  if (outputPaths.some(file => [templatePath, probesPath].some(input => !path.relative(input, file)))) {
    throw new Error('Choose output paths separate from the template and probe map.');
  }
  const [template, probes, workflows] = await Promise.all([
    readJson(templatePath, 'template'),
    readJson(probesPath, 'probe map'),
    args.fromApi
      ? readApiWorkflows({ baseUrl: env.N8N_URL, apiKey: env.N8N_API_KEY })
      : realpath(args.folder).then(folder =>
        readFolderWorkflows(folder, { excludePaths: [...outputPaths, templatePath, probesPath] })),
  ]);
  const settings = {
    baseUrl: args.baseUrl ?? (env.N8N_URL || 'http://localhost:5678'),
    tableId: args.tableId ?? (env.CANARY_TABLE_ID || undefined),
    intervalHours: args.intervalHours,
    telegramCredentialId: args.telegramCredentialId ?? env.TELEGRAM_CREDENTIAL_ID,
    telegramChatId: args.telegramChatId ?? env.TELEGRAM_CHAT_ID,
    smtpCredentialId: args.smtpCredentialId ?? env.SMTP_CREDENTIAL_ID,
    emailFrom: args.emailFrom ?? env.EMAIL_FROM,
    emailTo: args.emailTo ?? env.EMAIL_TO,
  };
  const { workflow, report } = generateCanary({ template, probes, credentials: extractCredentials(workflows), ...settings });
  const outputs = reportDest ? [{ ...reportDest, value: report }] : [];
  outputs.push({ ...workflowDest, value: workflow });
  await writeOutputs(outputs);
  console.log('Wrote %s (%d monitored, %d not monitored).', args.out, report.monitored.length, report.notMonitored.length);
  if (report.monitored.length) {
    console.log('For editor imports, set the four execution-saving controls to “Do not save” before running. See README step 5.');
  } else {
    console.log('Inventory only. This workflow has no probes to run.');
  }
  if (report.monitored.length && !settings.tableId) {
    console.log('On its first run, n8n will create or reuse the "Credential canary state" Data Table in this project.');
  }
  if (report.monitored.length && !settings.telegramCredentialId && !settings.smtpCredentialId) {
    console.log('Monitor-only mode. Configure Telegram or email to receive transition alerts.');
  }
  for (const { name, type, id, reason } of report.notMonitored) {
    console.log('Not monitored: %s', JSON.stringify({ name, type, id, reason }));
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
