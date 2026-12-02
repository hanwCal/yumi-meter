import { withoutDuplicateDefaults } from './profiles.mjs';

export function createMonitor(profiles, readers) {
  const states = new Map();
  const jobs = new Map();
  const sources = new Map();
  // Local CLI registrations can change the file while this process runs.
  function checkSource(profile) {
    const key = JSON.stringify([profile.provider, profile.home, profile.email, profile.workspaceId, profile.keyEnv, profile.projectId]);
    if (sources.get(profile.id) !== key) {
      forget(profile.id);
      sources.set(profile.id, key);
    }
  }
  let checkedAt = null;
  const empty = { plan: null, windows: [], status: 'pending', updatedAt: null, error: null };

  function snapshot() {
    const current = profiles.list();
    for (const profile of current) checkSource(profile);
    const accounts = current.map((p) => ({ ...p, ...empty, ...states.get(p.id) }));
    return {
      refreshing: jobs.size > 0, checkedAt,
      accounts: withoutDuplicateDefaults(accounts, current).map(({ workspaceId, ...row }) => row),
    };
  }
  function refresh(requested = profiles.list()) {
    for (const profile of requested) {
      checkSource(profile);
      if (jobs.has(profile.id)) continue;
      const ticket = Symbol();
      jobs.set(profile.id, ticket);
      Promise.resolve().then(() => readers[profile.provider](profile)).then(
        (data) => {
          if (jobs.get(profile.id) !== ticket) return;
          states.set(profile.id, { ...data, status: 'ready', updatedAt: new Date().toISOString(), error: null });
        },
        (error) => {
          if (jobs.get(profile.id) !== ticket) return;
          const last = states.get(profile.id);
          states.set(profile.id, {
            ...last, status: last?.updatedAt ? 'stale' : 'error',
            error: error instanceof Error ? error.message : 'Usage could not be read.',
          });
        },
      ).finally(() => {
        if (jobs.get(profile.id) !== ticket) return;
        jobs.delete(profile.id);
        if (!jobs.size) checkedAt = new Date().toISOString();
      });
    }
  }
  function forget(id) {
    // An in-flight result for the previous login must never populate an edited account.
    jobs.delete(id);
    states.delete(id);
    sources.delete(id);
  }
  return { snapshot, refresh, forget };
}
