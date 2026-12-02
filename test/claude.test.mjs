import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { readClaude } from '../src/claude.mjs';

// A CLI fixture exercises the same login and stream-json protocol as the real reader.
async function usingClaude(t, login, report, { hang = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'yumi-meter-claude-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previousPath = process.env.PATH;
  process.env.PATH = home + delimiter + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  await writeFile(join(home, 'claude'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(home)} ||
    process.env.CLAUDE_CODE_SAFE_MODE !== '1') process.exit(2);
if (args.join(' ') === 'auth status') {
  const login = ${JSON.stringify(login)};
  console.log(JSON.stringify(login));
  process.exit(login.loggedIn ? 0 : 1);
}
const flags = ['-p', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--verbose'];
if (!flags.every((flag) => args.includes(flag)) || args.at(-1) !== '/usage' ||
    args[args.indexOf('--output-format') + 1] !== 'stream-json') process.exit(2);
if (${hang}) {
  setInterval(() => {}, 5000);
} else {
  console.log(JSON.stringify({type: 'system', subtype: 'init'}));
  console.log(JSON.stringify({type: 'assistant', usage_report: ${JSON.stringify(report) ?? 'undefined'}}));
  console.log(JSON.stringify({type: 'result', result: 'Private text must stay out of the snapshot'}));
}
`, { mode: 0o755 });
  return (options) => readClaude({ home }, options);
}

const subscription = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' };

test('reports every scoped meter, reset and monthly spend from the assistant event', async (t) => {
  const read = await usingClaude(t, subscription, { rate_limits: {
    limits: [
      { kind: 'session', group: 'session', percent: 0, resets_at: '2026-12-02T01:30:00-08:00' },
      { kind: 'weekly_scoped', group: 'weekly', percent: 89.5, resets_at: null,
        scope: { model: { display_name: 'Model A' } } },
    ],
    extra_usage: { is_enabled: true, used_credits: 429, monthly_limit: 5000, currency: 'USD' },
  } });
  const snapshot = await read();
  assert.equal(snapshot.plan, 'max');
  assert.deepEqual(snapshot.windows, [
    { id: 'session/session', label: 'Session', role: 'session', usedPercent: 0, resetAt: '2026-12-02T09:30:00.000Z', minutes: null },
    { id: 'weekly/weekly_scoped/Model%20A', label: 'Weekly · Model A', role: 'other', usedPercent: 89.5, resetAt: null, minutes: null },
  ]);
  assert.match(snapshot.credits, /USD\s4\.29 spent of USD\s50\.00 monthly cap/);
});

test('identifies only unscoped session and model-scoped weekly Fable quota, including zero usage', async (t) => {
  const model = (display_name) => ({model:{display_name}});
  const surface = {surface:{display_name:'Fable'}};
  const limits = [
    ['session',null], ['session',surface], ['weekly_all',null], ['weekly_scoped',model('Fable')],
    ['weekly_scoped',model('Claude Fable 5.2')], ['weekly_scoped',surface],
    ['weekly_scoped',{...model('Fable'),...surface}], ['weekly_scoped',model('Fable credit pool')],
    ['unknown',model('Fable')], ['weekly_scoped',model('Opus')],
  ].map(([kind,scope])=>({group:kind==='session'?'session':'weekly',kind,scope,percent:0,resets_at:null}));
  const read=await usingClaude(t,subscription,{rate_limits:{limits,extra_usage:{is_enabled:true,used_credits:100,currency:'USD'}}});
  const result=await read();
  assert.deepEqual(result.windows.map((w)=>w.role),['session','other','other','fable','fable','other','other','other','other','other']);
  assert.ok(result.windows.every((w)=>w.usedPercent===0));
  assert.equal(result.windows[3].label, result.windows[5].label);
});

test('distinguishes missing data from an explicitly empty set of meters', async (t) => {
  const read = await usingClaude(t, subscription, { rate_limits: { limits: [] } });
  assert.deepEqual(await read(), { plan: 'max', windows: [], credits: null });
});

test('reports unavailable limits on temporary lookup failures', async (t) => {
  const read = await usingClaude(t, subscription, { rate_limits: null });
  await assert.rejects(read(), /could not retrieve quota/);
});

test('shows an explicit eligibility or version error if /usage only returns text', async (t) => {
  const read = await usingClaude(t, subscription);
  await assert.rejects(read(), /no structured \/usage report/);
});

test('returns a login action when auth status exits signed out', async (t) => {
  const read = await usingClaude(t, { loggedIn: false, authMethod: 'none' });
  await assert.rejects(read(), /Sign in to Claude Code/);
});

test('rejects API billing separately from missing credentials', async (t) => {
  const read = await usingClaude(t, { loggedIn: true, authMethod: 'api_key' });
  await assert.rejects(read(), /different billing provider/);
});

test('terminates a stalled CLI read', async (t) => {
  const read = await usingClaude(t, subscription, null, { hang: true });
  await assert.rejects(read({ timeoutMs: 500 }), /timed out/);
});
