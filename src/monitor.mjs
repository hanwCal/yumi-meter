export function createMonitor(profiles, readers) {
  const states = new Map();
  const jobs = new Map();
  let checkedAt = null;
  const empty = { plan: null, windows: [], status: 'pending', updatedAt: null, error: null };

  function snapshot() {
    return {
      refreshing: jobs.size > 0, checkedAt,
      accounts: profiles.list().map((p) => ({ ...p, ...empty, ...states.get(p.id) })),
    };
  }
  function refresh(requested = profiles.list()) {
    for (const profile of requested) {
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
  }
  return { snapshot, refresh, forget };
}
