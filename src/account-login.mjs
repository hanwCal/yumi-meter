import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { readCodex } from './codex.mjs';
import { claudeEnvironment, readClaude } from './claude.mjs';
import { createProfiles, defaultConfigPath, InputError, normalizeEmail } from './profiles.mjs';

const execute = promisify(execFile);
const syncProgram = fileURLToPath(new URL('./console-sync.mjs', import.meta.url));
const readers = { codex: readCodex, claude: readClaude };

export function normalizeLoginRequest(input) {
  if (!input || !['codex', 'claude'].includes(input.provider)) throw new InputError('Choose Codex or Claude.');
  const email = normalizeEmail(input.email);
  if (!email) throw new InputError('Enter a valid provider sign-in email.');
  const request = { provider: input.provider, email };
  if (input.plan != null) {
    if (input.provider !== 'claude' || typeof input.plan !== 'string') throw new InputError('Workspace labels apply to Claude accounts.');
    const plan = input.plan.trim();
    if (!plan || plan.length > 80 || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._·()+%-]*$/u.test(plan) ||
        /^(?:sk-|gh[pousr]_|github_pat_|eyJ)/i.test(plan)) {
      throw new InputError('Use a short workspace label starting with a letter or number, without emails or paths.');
    }
    request.plan = plan;
  }
  return request;
}

function accountLabel(email) {
  const name = email.replace('@', ' · ').replace(/[^a-z0-9 ._·()+%-]/g, '-');
  if (name.length <= 80 && /^[a-z0-9]/.test(name) && name === email.replace('@', ' · ') &&
      !/^(?:sk-|gh[pousr]_|github_pat_|eyj)/.test(name)) return name;
  const shortId = createHash('sha256').update(email).digest('hex').slice(0, 10);
  return 'Account ' + name.slice(0, 58) + ' · ' + shortId;
}

async function interactiveLogin({ provider, email }, home) {
  const env = provider === 'claude' ? await claudeEnvironment({ home }) : { ...process.env, CODEX_HOME: home };
  const args = provider === 'claude' ? ['auth', 'login', '--claudeai', '--email', email] : ['login'];
  if (provider === 'codex') {
    console.log('In the Codex browser sign-in, choose ' + email + '. If your browser selects another account, open the provider sign-in link in a different browser profile.');
  }
  return new Promise((done, fail) => {
    const child = spawn(provider, args, { env, stdio: 'inherit', shell: false });
    child.once('error', (error) => fail(new Error(error.code === 'ENOENT'
      ? 'Install the provider CLI and try again.' : 'The subscription sign-in could not start.')));
    child.once('close', (code) => code === 0 ? done() : fail(new Error('Subscription sign-in did not finish.')));
  });
}

async function discardLogin(provider, home) {
  const env = provider === 'claude' ? await claudeEnvironment({ home }) : { ...process.env, CODEX_HOME: home };
  const args = provider === 'claude' ? ['auth', 'logout'] : ['logout'];
  await execute(provider, args, { env, timeout: 10_000, maxBuffer: 64_000 });
}

function findManaged(profiles, { provider, email, plan }) {
  return profiles.find((p) => p.home && p.provider === provider && p.email === email &&
    (p.planLabel ?? '').toLowerCase() === (plan ?? '').toLowerCase());
}

// Sign-in homes cannot be moved after login: Claude's macOS Keychain namespace
// depends on CLAUDE_CONFIG_DIR. A retry uses its own private directory until
// identity verification succeeds; a mismatched login never replaces an account.
export async function loginAccount(input, {
  configPath = defaultConfigPath(), signIn = interactiveLogin, discard = discardLogin,
  readIdentity = (p) => readers[p.provider](p, { identityOnly: true }),
} = {}) {
  const request = normalizeLoginRequest(input);
  const store = createProfiles(configPath);
  const existing = findManaged(store.list(), request);
  if (existing) {
    const result = await readIdentity(existing).catch(() => null);
    if (normalizeEmail(result?.email) === request.email &&
        (!existing.workspaceId || result?.workspaceId === existing.workspaceId)) return existing;
  }
  const base = join(dirname(configPath), 'logins', request.provider);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const home = await mkdtemp(join(base, 'profile-'));
  let signedIn = false;
  try {
    await signIn(request, home);
    signedIn = true;
    const actual = await readIdentity({ provider: request.provider, home });
    if (!normalizeEmail(actual?.email)) throw new Error('The provider did not confirm a subscription email. Try the subscription sign-in again.');
    if (normalizeEmail(actual.email) !== request.email) throw new Error('The provider signed in a different email. Choose the requested account and try again.');
    const profile = store.upsert({
      provider: request.provider, email: request.email,
      label: accountLabel(request.email), planLabel: request.plan, home,
      workspaceId: request.provider === 'claude' ? actual.workspaceId : undefined,
    }, { matchVerifiedLogin: true });
    return profile;
  } catch (error) {
    // On macOS a successful provider login may have a Keychain credential
    // tied to this directory. Ask the provider to discard only the brand-new,
    // rejected login before removing that directory. Never touch previous homes.
    let cleanupFailed = false;
    if (signedIn) {
      try { await discard(request.provider, home); } catch { cleanupFailed = true; }
    }
    await rm(home, { recursive: true, force: true });
    if (cleanupFailed) throw new Error(error.message + ' The provider did not confirm cleanup of this temporary sign-in.');
    throw error;
  }
}

export async function syncIfConnected(configPath = defaultConfigPath()) {
  try { await access(join(dirname(configPath), 'console.json')); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  try { await execute(process.execPath, [syncProgram, 'sync'], { timeout: 180_000 }); }
  catch { throw new Error('This account is saved. The Console sync did not complete. Run npm run console:sync to retry.'); }
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ args: process.argv.slice(2), options: {
      provider: { type: 'string' }, email: { type: 'string' }, plan: { type: 'string' },
    } });
    const profile = await loginAccount(values);
    console.log('Verified ' + profile.provider + ' sign-in for ' + profile.email + (profile.planLabel ? ' · ' + profile.planLabel : '') + '.');
    if (await syncIfConnected()) console.log('Updated your private Console Meter.');
    else console.log('The profile is saved on this Mac. Connect the collector to see it in Console Meter.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
