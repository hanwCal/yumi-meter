import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMeterServer } from '../src/server.mjs';
import { collectSnapshot } from '../src/console-sync.mjs';
import { createProfiles } from '../src/profiles.mjs';

async function startServer(t, options) {
  const server = createMeterServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const close = async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  };
  t.after(close);
  async function call(method, path, body, headers = {}) {
    return fetch(origin + path, {
      method,
      headers: { origin, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function usage(ready = () => true) {
    const deadline = Date.now() + 2500;
    do {
      const response = await call('GET', '/api/usage');
      assert.equal(response.status, 200);
      const data = await response.json();
      if (!data.refreshing && ready(data)) return data;
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail('Meter did not publish the expected state.');
  }
  return { call, close, origin, usage };
}

test('demo exposes complete provider-specific snapshots and stable reset times', async (t) => {
  const api = await startServer(t, { demo: true });
  const before = await api.usage((data) => data.accounts.every((a) => a.status === 'ready'));
  assert.equal(before.demo, true);
  assert.equal(before.accounts.length, 3);
  assert.ok(before.checkedAt);
  const account = (provider) => before.accounts.find((row) => row.provider === provider);
  assert.deepEqual(account('codex').windows.map((w) => w.minutes), [300, 10080]);
  assert.ok(account('claude').windows.some((w) => w.label.includes('Sonnet')));
  assert.deepEqual(account('openai-api').windows, []);
  assert.ok(account('openai-api').spend[0].amount > 0);
  assert.ok(before.accounts.every((row) => Number.isFinite(Date.parse(row.updatedAt))));
  assert.ok((await api.call('POST', '/api/refresh', {})).ok);
  const after = await api.usage();
  assert.deepEqual(after.accounts.map((row) => row.windows), before.accounts.map((row) => row.windows));
});

test('account creation, edits and removal work through HTTP in demo mode', async (t) => {
  const api = await startServer(t, { demo: true });
  const newAccount = { provider: 'anthropic-api', label: 'Engineering', keyEnv: 'ENGINEERING_BILLING' };
  assert.ok((await api.call('PUT', '/api/accounts', newAccount)).ok);
  const { accounts } = await api.usage();
  const added = accounts.find((row) => row.label === 'Engineering');
  assert.equal(added.status, 'ready');
  assert.ok(added.spend.length);
  assert.ok((await api.call('PUT', '/api/accounts', {
    ...newAccount, id: added.id, label: 'Engineering revised',
  })).ok);
  const revised = await api.usage();
  assert.equal(revised.accounts.length, 4);
  assert.equal(revised.accounts.find((row) => row.id === added.id).label, 'Engineering revised');
  assert.ok((await api.call('DELETE', '/api/accounts/' + added.id, {})).ok);
  assert.equal((await api.usage()).accounts.length, 3);
});

test('foreign request origins and host headers are rejected', async (t) => {
  const api = await startServer(t, { demo: true });
  const foreignOrigin = await api.call('POST', '/api/refresh', {}, { origin: 'https://external.example' });
  assert.equal(foreignOrigin.status, 403);
  // Use native HTTP so the request carries exactly the specified Host header.
  const foreignHost = await new Promise((resolve, reject) => {
    request(api.origin + '/api/usage', { headers: { host: 'external.example' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject).end();
  });
  assert.ok([400, 403].includes(foreignHost));
});

test('ordinary API response headers appear on the matching billing profile', async (t) => {
  const api = await startServer(t, { demo: true });
  const profile = (await api.usage()).accounts.find((p) => p.provider === 'openai-api');
  const response = await api.call('POST', '/api/accounts/' + profile.id + '/observations', {
    model: 'example-model', observedAt: new Date().toISOString(),
    headers: { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '42', 'x-ratelimit-reset-requests': '3m' },
  });
  assert.ok(response.ok);
  const snapshots = (await api.usage()).accounts;
  const row = snapshots.find((p) => p.id === profile.id).observations[0];
  assert.equal(row.remaining, 42);
  assert.ok(Date.parse(row.resetAt) > Date.now());
  assert.ok(snapshots.filter((p) => p.id !== profile.id).every((p) => !p.observations?.length));
  await api.call('DELETE', '/api/accounts/' + profile.id, {});
  assert.equal((await api.call('POST', '/api/accounts/' + profile.id + '/observations', {})).status, 404);
});

test('plan rename and reset preserve the subscription tier, workspace and current quota through sync', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'yumi-plan-names-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'accounts.json');
  const profiles = createProfiles(configPath, []);
  const codex = profiles.upsert({ provider: 'codex', label: 'Work Codex' });
  const claude = profiles.upsert({ provider: 'claude', label: 'Work Claude', planLabel: 'Studio' });
  const billing = profiles.upsert({ provider: 'openai-api', label: 'Billing', keyEnv: 'TEST_ADMIN' });
  const readers = Object.fromEntries(['codex', 'claude', 'openai-api'].map((provider) => [
    provider, async () => ({ plan: provider === 'claude' ? 'max' : 'pro', windows: [{ label: 'Session', usedPercent: 17 }] }),
  ]));
  const api = await startServer(t, { configPath, readers });
  const before = await api.usage();
  const rename = (id, name) => api.call('PUT', '/api/accounts/' + id + '/plan-name', { name });
  assert.ok((await rename(codex.id, ' 個人 / Work ')).ok);
  const response = await rename(claude.id, 'Design & QA');
  assert.ok(response.ok);
  const updated = await response.json();
  const row = updated.accounts.find((p) => p.id === claude.id);
  assert.equal(row.planDisplayName, 'Design & QA');
  assert.equal(row.planLabel, 'Studio');
  assert.equal(row.plan, 'max');
  const prior = before.accounts.find((p) => p.id === claude.id);
  assert.equal(row.updatedAt, prior.updatedAt);
  assert.deepEqual(row.windows, prior.windows);
  for (const bad of [null, 'foo\u202e', 'foo\nbar', 'x'.repeat(81)]) assert.equal((await rename(codex.id, bad)).status, 400);
  assert.equal((await rename(billing.id, 'Billing name')).status, 400);
  // An ordinary profile edit or refreshed login does not inadvertently clear the independent display name.
  profiles.upsert({ id: codex.id, provider: 'codex', label: 'Edited account' });
  const hostedRows = async () => (await collectSnapshot(createProfiles(configPath).list(), readers)).accounts;
  const hosted = await hostedRows();
  assert.equal(hosted.find((p) => p.provider === 'codex').planDisplayName, '個人 / Work');
  assert.equal(hosted.find((p) => p.provider === 'claude').planLabel, 'Studio');
  assert.equal(hosted.find((p) => p.provider === 'claude').planDisplayName, 'Design & QA');
  assert.ok(!Object.hasOwn(hosted.find((p) => p.provider === billing.provider), 'planDisplayName'));
  await api.close();
  const restarted = await startServer(t, { configPath, readers });
  const persisted = (await restarted.usage()).accounts.find((p) => p.id === claude.id);
  assert.equal(persisted.planDisplayName, 'Design & QA');
  assert.ok((await restarted.call('PUT', '/api/accounts/' + claude.id + '/plan-name', { name: '' })).ok);
  const reset = (await hostedRows()).find((p) => p.provider === 'claude');
  assert.ok(!Object.hasOwn(reset, 'planDisplayName'));
  assert.equal(reset.planLabel, 'Studio');
  assert.equal(reset.plan, 'max');
});

test('profile edits persist and one unavailable provider preserves its last good reading', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'yumi-meter-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'accounts.json');
  let failClaude = false;
  let percent = 10;
  const readers = {
    codex: async () => ({ plan: 'plus', windows: [{ id: 'codex', usedPercent: percent }] }),
    claude: async () => {
      if (failClaude) throw new Error('Fixture provider unavailable.');
      return { plan: 'max', windows: [{ id: 'claude', usedPercent: 31 }] };
    },
  };
  const api = await startServer(t, { configPath, readers });
  const initial = await api.usage((s) => s.accounts.every((a) => a.status === 'ready'));
  const previous = initial.accounts.find((a) => a.provider === 'claude');
  percent = 27;
  failClaude = true;
  assert.ok((await api.call('POST', '/api/refresh', {})).ok);
  const fresh = await api.usage((s) => s.accounts.some((a) => a.status === 'stale'));
  const stale = fresh.accounts.find((a) => a.id === previous.id);
  assert.equal(stale.updatedAt, previous.updatedAt);
  assert.deepEqual(stale.windows, previous.windows);
  assert.match(stale.error, /unavailable/);
  assert.equal(fresh.accounts.find((a) => a.provider === 'codex').windows[0].usedPercent, 27);
  assert.ok((await api.call('PUT', '/api/accounts', {
    provider: 'codex', home: dir, label: 'Separate login',
  })).ok);
  const saved = await api.usage();
  const separate = saved.accounts.find((a) => a.label === 'Separate login');
  assert.ok(separate.id);
  const file = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(file.accounts.find((a) => a.id === separate.id).home, dir);
  assert.ok(!file.accounts.some((a) => Object.hasOwn(a, 'windows')));
  await api.close();
  const restarted = await startServer(t, { configPath, readers });
  assert.ok((await restarted.usage()).accounts.some((a) => a.id === separate.id));
});
