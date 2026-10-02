// Run from the checkout with Docker and the pinned n8n image already installed.
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateCanary } from '../src/generate.js';
import { buildFixture, mockUrl } from './smoke/fixture.mjs';
import { buildRenewalWorkflow } from './smoke/renewal.mjs';

const readJson = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const template = await readJson('../templates/probe.n8n.json');
const { workflow } = generateCanary({
  credentials: [{ id: 'fake-smoke-slack', name: 'Mailbox <QA> & sales', type: 'slackOAuth2Api' }],
  template,
  probes: await readJson('../config/probes.json'),
  baseUrl: 'http://127.0.0.1:5678',
  telegramCredentialId: 'fake-smoke-telegram', telegramChatId: '-42',
  smtpCredentialId: 'fake-smoke-smtp', emailFrom: 'from@example.invalid', emailTo: 'to@example.invalid',
});

const image = 'docker.n8n.io/n8nio/n8n:2.49.9';
const runner = fileURLToPath(new URL('./smoke/', import.meta.url));
const fixtures = [...buildFixture(workflow), buildRenewalWorkflow(generateCanary, template, mockUrl)];
const result = spawnSync('docker', [
  'run', '--rm', '--init', '-i', '--pull=never', '--network', 'none',
  '--volume', runner + ':/smoke:ro',
  '--env', 'N8N_DIAGNOSTICS_ENABLED=false', '--env', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
  '--env', 'N8N_LOG_LEVEL=error', '--entrypoint', 'timeout', image, '360', 'node', '/smoke/run.mjs',
], { input: JSON.stringify(fixtures), stdio: ['pipe', 'inherit', 'inherit'] });
if (result.error) console.error('Docker could not start. Check that Docker is available.');
if (result.status === 125) console.error('Docker could not launch the fixture. This check needs the local image ' + image + '.');
process.exitCode = result.status ?? 1;
