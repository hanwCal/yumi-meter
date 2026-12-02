import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';

export const defaultProfiles = [
  { id: 'codex-default', label: 'Default Codex', provider: 'codex' },
  { id: 'claude-default', label: 'Default Claude', provider: 'claude' },
];

export class InputError extends Error {}

function parseProfile(input, id) {
  if (!input || typeof input !== 'object') throw new InputError('Enter an account.');
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 80) {
    throw new InputError('Use an account name of 1 to 80 characters.');
  }
  if (!['codex', 'claude', 'openai-api', 'anthropic-api'].includes(input.provider)) {
    throw new InputError('Choose a supported provider.');
  }
  const profile = { id, label: input.label.trim(), provider: input.provider };
  if (input.planLabel != null && input.planLabel !== '') {
    if (input.provider !== 'claude' || typeof input.planLabel !== 'string' ||
        !input.planLabel.trim() || input.planLabel.trim().length > 80) {
      throw new InputError('Use a Claude workspace or plan name of 1 to 80 characters.');
    }
    profile.planLabel = input.planLabel.trim();
  }
  if (input.provider.endsWith('-api')) {
    if (typeof input.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(input.keyEnv)) {
      throw new InputError('Enter the environment variable name that holds your admin key.');
    }
    profile.keyEnv = input.keyEnv;
    if (input.provider === 'openai-api' && input.projectId != null && input.projectId !== '') {
      if (typeof input.projectId !== 'string' || !/^proj[-_][a-zA-Z0-9_-]{1,120}$/.test(input.projectId)) {
        throw new InputError('OpenAI project IDs start with proj_ or proj-.');
      }
      profile.projectId = input.projectId;
    }
  } else if (input.home != null && input.home !== '') {
    if (typeof input.home !== 'string' || /[\x00-\x1f]/.test(input.home) || input.home.length > 4096) {
      throw new InputError('Enter a valid configuration directory.');
    }
    const expanded = input.home === '~' ? homedir()
      : input.home.startsWith('~/') ? join(homedir(), input.home.slice(2)) : input.home;
    if (!isAbsolute(expanded)) throw new InputError('Use an absolute directory or a path starting with ~/.');
    profile.home = normalize(expanded);
  }
  return profile;
}

export function defaultConfigPath() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'yumi-meter', 'accounts.json');
}

function readProfiles(path, defaults) {
  if (!path) return structuredClone(defaults);
  let contents;
  try { contents = readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return structuredClone(defaults); throw error; }
  try {
    const data = JSON.parse(contents);
    if (data.version !== 1 || !Array.isArray(data.accounts)) throw new Error();
    const ids = new Set();
    return data.accounts.map((p) => {
      if (!p || typeof p.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.id) || ids.has(p.id)) throw new Error();
      ids.add(p.id);
      return parseProfile(p, p.id);
    });
  } catch { throw new Error('Invalid Yumi Meter accounts.json. Check its format before restarting.'); }
}

export function createProfiles(path, defaults = defaultProfiles) {
  let accounts = readProfiles(path, defaults);
  function save(next) {
    if (path) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = path + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, accounts: next }, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, path);
    }
    accounts = next;
  }
  return {
    list: () => accounts,
    upsert(input) {
      const existing = accounts.find((p) => p.id === input?.id);
      if (input?.id != null && !existing) throw new InputError('Account no longer exists. Refresh and try again.');
      const profile = parseProfile(input, existing?.id || randomUUID());
      const scope = profile.home ?? profile.keyEnv ?? '';
      if (accounts.some((p) => p.id !== profile.id && p.provider === profile.provider &&
          (p.home ?? p.keyEnv ?? '') === scope && p.projectId === profile.projectId)) {
        throw new InputError('An account already uses that provider and configuration. Choose its other login directory or key variable.');
      }
      if (accounts.some((p) => p.id !== profile.id && p.provider === profile.provider && p.label === profile.label &&
          (p.planLabel || '') === (profile.planLabel || ''))) {
        throw new InputError('Choose a distinct account name or a distinct Claude plan under this account.');
      }
      save(existing ? accounts.map((p) => p.id === profile.id ? profile : p) : [...accounts, profile]);
      return profile;
    },
    remove(id) {
      if (!accounts.some((p) => p.id === id)) throw new InputError('Account no longer exists.');
      save(accounts.filter((p) => p.id !== id));
    },
  };
}
