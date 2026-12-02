import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readCodex } from '../src/codex.mjs';

let sandbox;
const originalPath = process.env.PATH;
before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'yumi-meter-codex-'));
  const command = join(sandbox, 'codex');
  await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.env.CODEX_HOME;
const fixture = JSON.parse(fs.readFileSync(path.join(home, 'fixture.json')));
fs.writeFileSync(path.join(home, 'pid'), String(process.pid));
let initialized = false;
function reply(value) { console.log(JSON.stringify(value)); }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize' && params.clientInfo.name) {
    reply({ method: 'account/updated', params: {} });
    reply({ id, result: {} });
  } else if (method === 'initialized') {
    initialized = true;
  } else if (method === 'account/read' && initialized && params.refreshToken === false) {
    reply({ id, result: { account: fixture.account } });
  } else if (method === 'account/rateLimits/read') {
    if (fixture.hang) return;
    if (fixture.error) reply({ id, error: { message: fixture.error } });
    else reply({ id, result: fixture.limits });
  } else {
    reply({ id, error: { message: 'unexpected request' } });
  }
});
`);
  await chmod(command, 0o700);
  process.env.PATH = sandbox + delimiter + originalPath;
});
after(async () => {
  process.env.PATH = originalPath;
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});

const account = { type: 'chatgpt', email: 'must-remain-private@example.test', planType: 'plus' };
async function profile(id, fixture) {
  const home = join(sandbox, id);
  await mkdir(home);
  await writeFile(join(home, 'fixture.json'), JSON.stringify({ account, ...fixture }));
  return { id, label: id, provider: 'codex', home };
}

test('reads distinct buckets and emits only quota fields', async () => {
  const measurement = await readCodex(await profile('multiple', { limits: {
    accountId: 'private-account-id',
    rateLimits: { primary: { usedPercent: 2 } },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1730947200 },
        credits: { balance: '12.25', unlimited: false },
      },
      another: {
        limitName: 'Other model',
        secondary: { usedPercent: 88, windowDurationMins: 10080, resetsAt: null },
      },
    },
  } }));
  assert.deepEqual(measurement, { plan: 'plus', credits: '12.25', windows: [
    { id: 'codex/primary', label: 'Codex · 5 hours', role: 'session', usedPercent: 0, minutes: 300,
      resetAt: new Date(1730947200 * 1000).toISOString() },
    { id: 'another/secondary', label: 'Other model · 7 days', role: 'other', usedPercent: 88,
      minutes: 10080, resetAt: null },
  ] });
});

test('accepts the older single-bucket response with sparse metadata', async () => {
  const result = await readCodex(await profile('single', {
    account: { type: 'chatgpt' }, limits: {
      rateLimits: { planType: 'pro', credits: { unlimited: true },
        primary: { usedPercent: 100, resetsAt: null }, secondary: null },
    },
  }));
  assert.deepEqual(result, { plan: 'pro', credits: 'Unlimited', windows: [
    { id: 'codex/primary', label: 'Codex · Primary', role: 'other', usedPercent: 100, resetAt: null, minutes: null },
  ] });
});

test('weekly-only general quotas and model-specific primaries never become session percentages', async () => {
  const result = await readCodex(await profile('weekly-only', { limits: { rateLimitsByLimitId: {
    spark: { limitName: 'Codex', primary: { usedPercent: 50, windowDurationMins: 300 } },
    codex: { primary: { usedPercent: 0, windowDurationMins: 10080 } },
  } } }));
  assert.deepEqual(result.windows.map((window) => window.role), ['other', 'other']);
});

test('reports missing subscription login and sanitizes provider errors', async () => {
  await assert.rejects(readCodex(await profile('none', { account: null })), /Sign in to Codex/);
  await assert.rejects(readCodex(await profile('apikey', { account: { type: 'apiKey' } })),
    /different billing provider/);
  await assert.rejects(readCodex(await profile('error', { error: 'private-provider-message' })),
    { message: 'Codex could not read quota for this login.' });
});

test('includes an individual spend limit when it is the only quota', async () => {
  const meter = await readCodex(await profile('individual', { limits: { rateLimits: {
    individualLimit: { limit: '100', used: '6.5', remainingPercent: 93.5, resetsAt: 1730947200 },
  } } }));
  assert.deepEqual(meter.windows, [{
    id: 'codex/individual', label: 'Codex · Individual spend limit', role: 'other', usedPercent: 6.5,
    minutes: null, resetAt: new Date(1730947200 * 1000).toISOString(),
  }]);
});

test('times out and stops a stalled app-server', async () => {
  const hanging = await profile('hanging', { hang: true });
  await assert.rejects(readCodex(hanging, { timeoutMs: 800 }), /timed out/);
  const pid = Number(await readFile(join(hanging.home, 'pid'), 'utf8'));
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); }
    catch (err) { if (err.code === 'ESRCH') return; throw err; }
    await delay(50);
  }
  assert.fail('App-server was still running after timeout.');
});
