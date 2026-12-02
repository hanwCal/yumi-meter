import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLoginRequest } from '../src/account-login.mjs';

const commandName = 'Sign in.command';
const requestName = 'request.json';
const handoffPrefix = 'yumi-meter-login-';
const handlerPath = fileURLToPath(import.meta.url);
const cliPath = fileURLToPath(new URL('../src/account-login.mjs', import.meta.url));

export function parseLoginLink(raw) {
  // Validate the literal route before URL parsing can normalize control characters or paths.
  if (typeof raw !== 'string' || raw.length > 2048 || !/^yumimeter:\/\/login\?[^#\s\\]+$/u.test(raw) ||
      /[\u0000-\u001f\u007f]/u.test(raw) || /%(?![\da-f]{2})/iu.test(raw)) {
    throw new Error('Open the Add account link from Yumi Meter.');
  }
  const fields = Object.create(null);
  for (const [name, value] of new URL(raw).searchParams) {
    if (!['provider', 'email', 'plan'].includes(name) || Object.hasOwn(fields, name)) {
      throw new Error('The account link contains an unexpected or repeated field.');
    }
    if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error('The account link contains an invalid character.');
    fields[name] = value;
  }
  return normalizeLoginRequest(fields);
}

export function describeLogin({ provider, email, plan }) {
  const displayName = provider === 'codex' ? 'Codex' : 'Claude';
  return 'Sign in to ' + displayName + ' as ' + email + (plan ? '\nWorkspace or plan: ' + plan : '') +
    '\n\nTerminal will run the provider’s sign-in on this Mac. Complete sign-in in your browser to add the account.';
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function openTerminal(command) {
  const result = spawnSync('/usr/bin/open', ['-a', '/System/Applications/Utilities/Terminal.app', command], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('macOS could not open Terminal.');
}

function removeHandoff(dir) {
  for (const name of [commandName, requestName]) {
    try { unlinkSync(join(dir, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  rmdirSync(dir);
}

export function startTerminalLogin(request, settingsPath, open = openTerminal) {
  const { node } = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), handoffPrefix)); // mkdtemp creates a private 0700 directory.
  try {
    writeFileSync(join(dir, requestName), JSON.stringify({ request, expires: Date.now() + 300_000 }),
      { flag: 'wx', mode: 0o600 });
    const command = join(dir, commandName);
    // Only installer-controlled paths are written as shell syntax. Account fields travel as JSON.
    const runner = '#!/bin/sh\nexec ' + [node, handlerPath, 'terminal', settingsPath].map(shellQuote).join(' ') + ' "$0"\n';
    writeFileSync(command, runner, { flag: 'wx', mode: 0o700 });
    open(command);
  } catch (error) {
    removeHandoff(dir);
    throw error;
  }
}

function takeRequest(command) {
  const dir = dirname(command);
  const info = lstatSync(dir);
  if (basename(command) !== commandName || !/^yumi-meter-login-[A-Za-z0-9]{6}$/.test(basename(dir)) ||
      realpathSync(dirname(dir)) !== realpathSync(tmpdir()) || !info.isDirectory() ||
      info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error('Invalid local sign-in handoff.');
  }
  const data = readFileSync(join(dir, requestName), 'utf8');
  removeHandoff(dir);
  const { request, expires } = JSON.parse(data);
  if (!Number.isFinite(expires) || expires < Date.now()) throw new Error('Sign-in expired. Open Add account again.');
  return normalizeLoginRequest(request);
}

export function runTerminalLogin(command, settingsPath, accountCli = cliPath) {
  const { node, environment } = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const { provider, email, plan } = takeRequest(command);
  const args = [accountCli, '--provider', provider, '--email', email];
  if (plan) args.push('--plan', plan);
  const result = spawnSync(node, args, { stdio: 'inherit', env: { ...process.env, ...environment }, shell: false });
  if (result.error) throw new Error('Could not start account sign-in. Reinstall the Yumi Meter collector.');
  return result.status ?? 1;
}

if (process.argv[1] === handlerPath) {
  try {
    const [action, settingsPath, input] = process.argv.slice(2);
    if (action === 'terminal') process.exitCode = runTerminalLogin(input, settingsPath);
    else if (action === 'describe') process.stdout.write(describeLogin(parseLoginLink(input)));
    else if (action === 'open') startTerminalLogin(parseLoginLink(input), settingsPath);
    else throw new Error('Unknown sign-in action.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
