import { execFile } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { createProfiles, defaultConfigPath, normalizeEmail, normalizePlanDisplayName, withoutDuplicateDefaults } from './profiles.mjs';
import { readCodex } from './codex.mjs';
import { readClaude } from './claude.mjs';
import { readApiSpend } from './api-spend.mjs';

const origin = 'https://console.yumihealth.ai';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const execute = promisify(execFile);
const readers = { codex: readCodex, claude: readClaude, 'openai-api': readApiSpend, 'anthropic-api': readApiSpend };

function displayLabel(value, kind) {
  if (typeof value === 'string' && value.length <= 80 && value === value.trim() &&
      /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._·()+%-]*$/u.test(value) && !/^(?:sk-|gh[pousr]_|github_pat_|eyJ)/i.test(value)) return value;
  return kind + ' ' + createHash('sha256').update(String(value)).digest('hex').slice(0, 10);
}

// Only these display fields are allowed to leave the device. Provider responses,
// login paths, key-variable names and error messages are deliberately excluded.
export async function collectSnapshot(profiles, providers = readers) {
  const observedAt = new Date().toISOString();
  const identities = profiles.map((p) => ({ ...p }));
  const accounts = await Promise.all(profiles.map(async (profile, i) => {
    const base = { label: displayLabel(profile.label,'Account'), provider: profile.provider, plan: null, windows: [] };
    if (profile.planLabel) base.planLabel = displayLabel(profile.planLabel,'Workspace');
    if (!profile.provider.endsWith('-api') && profile.planDisplayName) {
      const name = normalizePlanDisplayName(profile.planDisplayName);
      if (name) base.planDisplayName = name;
    }
    if (profile.email) base.email = profile.email;
    let data;
    try { data = await providers[profile.provider](profile, { includeEmail: true }); }
    catch {
      if (!profile.home && !profile.email && !profile.provider.endsWith('-api')) {
        const identity = await providers[profile.provider](profile, { identityOnly: true }).catch(() => null);
        const email = normalizeEmail(identity?.email);
        if (email) base.email = email;
        if (profile.provider === 'claude' && identity?.workspaceId) identities[i].workspaceId = identity.workspaceId;
      }
      return { ...base, status: 'unavailable', updatedAt: null };
    }
    if (!profile.provider.endsWith('-api')) {
      const actualEmail = normalizeEmail(data.email);
      if (profile.email && profile.email !== actualEmail) return { ...base, status: 'unavailable', updatedAt: null };
      if (actualEmail) base.email = actualEmail;
      if (profile.provider === 'claude' && data.workspaceId) identities[i].workspaceId = data.workspaceId;
    }
    const row = { ...base, plan: data.plan, status: 'ready', updatedAt: new Date().toISOString(),
      windows: (data.windows || []).map(({label, usedPercent, resetAt, role}) => {
        const window = {label, usedPercent, resetAt};
        if (!profile.provider.endsWith('-api') && (role === 'session' || role === 'other' ||
            (role === 'fable' && profile.provider === 'claude'))) window.role = role;
        return window;
      }) };
    if (profile.provider.endsWith('-api')) {
      if (Array.isArray(data.spend) && !data.notes?.some((note) => note.startsWith('Spend unavailable.'))) {
        row.spend = data.spend.map(({amount, currency}) => ({amount, currency}));
      }
      if (data.apiUsage) {
        const {inputTokens, outputTokens, requests} = data.apiUsage;
        row.apiUsage = {inputTokens, outputTokens, requests};
      }
      if (data.periodStart && data.periodEnd) {
        row.periodStart = data.periodStart;
        row.periodEnd = data.periodEnd;
      }
      if (data.rateLimits?.length) {
        row.rateLimits = data.rateLimits.map(({label, limits}) => ({
          label, limits: limits.map(({label, value}) => ({label, value})),
        }));
      }
    }
    return row;
  }));
  return { observedAt, accounts: withoutDuplicateDefaults(accounts, identities) };
}

async function credential(tenant, client, subscription) {
  if (!uuid.test(tenant) || !uuid.test(client)) throw new Error('Use the tenant and client IDs shown on the Console Meter page.');
  let subscriptionId;
  if (subscription) {
    try {
      const {stdout} = await execute('az', ['account', 'show', '--subscription', subscription,
        '--query', '{id:id,tenant:tenantId}', '-o', 'json', '--only-show-errors'], {timeout:15_000});
      const sub = JSON.parse(stdout);
      if (sub.tenant.toLowerCase() === tenant.toLowerCase() && uuid.test(sub.id)) subscriptionId = sub.id;
    } catch { /* The user may have removed this subscription from Azure CLI. */ }
    if (!subscriptionId) throw new Error('The selected Azure subscription must belong to the Console tenant.');
  } else {
    // On a multi-tenant workstation Azure CLI can select the active tenant's
    // user even when --tenant is passed. Pick a configured subscription only
    // when all matches name the same CLI user; otherwise require a choice.
    try {
      const {stdout} = await execute('az', ['account','list','--query',
        '[].{id:id,tenant:tenantId,user:user.name,state:state}', '-o', 'json', '--only-show-errors'], {timeout:15_000});
      const matches = JSON.parse(stdout).filter((s) => s.state === 'Enabled' && s.tenant?.toLowerCase() === tenant.toLowerCase() && uuid.test(s.id));
      if (new Set(matches.map(s => s.user)).size > 1) throw new Error('MULTIPLE_USERS');
      subscriptionId = matches[0]?.id;
    } catch (error) {
      if (error.message === 'MULTIPLE_USERS') throw new Error('Multiple Azure CLI users match this tenant. Connect with --subscription and your subscription ID.');
      // Engineers without an Azure subscription can still sign into the tenant.
    }
  }
  const selection = subscriptionId ? ['--subscription', subscriptionId] : ['--tenant', tenant];
  let stdout;
  try {
    ({stdout} = await execute('az', ['account', 'get-access-token', ...selection,
      '--scope', 'api://' + client + '/Meter.Sync', '--query', 'accessToken', '-o', 'tsv',
      '--only-show-errors'], { timeout: 25_000, maxBuffer: 128_000 }));
  } catch {
    throw new Error('Azure CLI could not obtain Meter access. Sign in with az login --tenant ' + tenant +
      ' --scope api://' + client + '/Meter.Sync and use an assigned engineering account.');
  }
  const token = stdout.trim();
  let claims;
  try { claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); } catch { /* Invalid Azure CLI response. */ }
  // The service validates the token. These comparisons pin this device to
  // the engineer who connected it, including when Azure CLI switches users.
  if (!claims || claims.tid?.toLowerCase() !== tenant.toLowerCase() || !uuid.test(claims.oid) ||
      ![client.toLowerCase(), 'api://' + client.toLowerCase()].includes(String(claims.aud).toLowerCase()) ||
      !String(claims.scp || '').split(' ').includes('Meter.Sync')) {
    throw new Error('Azure CLI returned a token for a different tenant, audience, or scope.');
  }
  return {token, owner: claims.oid.toLowerCase(), subscriptionId};
}

async function request(path, token, body) {
  let response;
  try {
    response = await fetch(origin + path, {
      method: body ? 'PUT' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(25_000),
      headers: { Authorization: 'Bearer ' + token, ...(body ? {'Content-Type': 'application/json'} : {}) },
      ...(body ? {body: JSON.stringify(body)} : {}),
    });
  } catch { throw new Error('Could not reach the Dev Console over HTTPS.'); }
  if (!response.ok) {
    const guidance = [302, 401, 403].includes(response.status) ? ' Check your engineer assignment and sign-in.'
      : response.status === 400 ? ' Check the subscription email, account alias, and plan name in your local profiles.'
      : response.status === 409 ? ' A more recent snapshot was already received.' : '';
    throw new Error('Console returned HTTP ' + response.status + '.' + guidance);
  }
  return response;
}

async function run(action, args) {
  const configPath = defaultConfigPath();
  const parent = dirname(configPath);
  const connectionFile = join(parent, 'console.json');
  if (action === 'list') {
    parseArgs({args, options:{}});
    const profiles = createProfiles(configPath).list();
    console.table(profiles.map(({id, provider, label, planLabel}) => ({
      id, provider, account:label, plan:planLabel || '',
    })));
    return;
  }
  if (action === 'remove') {
    const {values} = parseArgs({args, options:{id:{type:'string'}}});
    if (!values.id) throw new Error('Pass --id from profile:list to remove one profile.');
    createProfiles(configPath).remove(values.id);
    console.log('Removed the selected profile from Meter. Run console:sync to update your hosted view.');
    return;
  }
  if (action === 'add') {
    const options = Object.fromEntries(['account', 'provider', 'plan', 'home', 'key-env', 'project', 'id']
      .map((key) => [key, { type: 'string' }]));
    const {values} = parseArgs({args, options});
    const saved = createProfiles(configPath).upsert({
      id: values.id, label: values.account, provider: values.provider, planLabel: values.plan,
      home: values.home, keyEnv: values['key-env'], projectId: values.project,
    });
    console.log('Saved ' + saved.provider + ' profile ' + saved.id + '.');
    return;
  }
  if (action === 'connect') {
    const {values} = parseArgs({args, options: { tenant: {type:'string'}, client: {type:'string'}, subscription: {type:'string'} }});
    const {tenant, client} = values;
    const {token, owner, subscriptionId} = await credential(tenant, client, values.subscription);
    const response = await request('/api/meter/connection', token);
    const info = await response.json();
    if (info?.tenantId?.toLowerCase() !== tenant.toLowerCase() || info?.clientId?.toLowerCase() !== client.toLowerCase()) {
      throw new Error('The Dev Console did not confirm these connection settings.');
    }
    await mkdir(parent, {recursive:true, mode:0o700});
    const tmp = connectionFile + '.' + randomUUID() + '.tmp';
    await writeFile(tmp, JSON.stringify({tenant, client, owner, subscriptionId}) + '\n', {mode:0o600, flag:'wx'});
    await rename(tmp, connectionFile);
    console.log('Connected this device to your engineering account.');
    return;
  }
  if (action !== 'sync' || args.length) throw new Error('Use connect, sync, or add.');
  let config;
  try { config = JSON.parse(await readFile(connectionFile, 'utf8')); }
  catch { throw new Error('Connect this Mac first using the command on the Console Meter page.'); }
  const {token, owner} = await credential(config.tenant, config.client, config.subscriptionId);
  if (config.owner !== owner) throw new Error('The Azure CLI user changed. Reconnect explicitly before sharing readings.');
  try { process.loadEnvFile(join(parent, 'keys.env')); } catch (e) { if (e.code !== 'ENOENT') throw new Error('Could not load private API key settings.'); }
  const snapshot = await collectSnapshot(createProfiles(configPath).list());
  await request('/api/meter', token, snapshot);
  const ready = snapshot.accounts.filter((p) => p.status === 'ready').length;
  console.log('Synced ' + snapshot.accounts.length + ' profiles (' + ready + ' reporting) to your private Console Meter.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv[2], process.argv.slice(3)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
