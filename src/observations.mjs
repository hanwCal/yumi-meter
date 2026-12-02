import { InputError } from './profiles.mjs';

const supported = new Map();
for (const provider of ['openai-api', 'anthropic-api']) {
  const openAI = provider === 'openai-api';
  const dimensions = openAI ? ['requests', 'tokens', 'project-tokens']
    : ['requests', 'tokens', 'input-tokens', 'output-tokens', 'priority-input-tokens', 'priority-output-tokens'];
  const names = new Map();
  for (const dimension of dimensions) {
    for (const field of ['limit', 'remaining', 'reset']) {
      const name = openAI ? 'x-ratelimit-' + field + '-' + dimension
        : 'anthropic-' + (dimension.startsWith('priority-') ? '' : 'ratelimit-') + dimension + '-' + field;
      names.set(name, { dimension, field });
    }
  }
  supported.set(provider, names);
}

function timestamp(value) {
  // Require an explicit zone, and reject calendar dates that Date.parse would normalize.
  const pattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
  const match = typeof value === 'string' && value.length <= 64 && pattern.exec(value);
  const ms = match ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || new Date(match[1] + 'T00:00:00Z').toISOString().slice(0, 10) !== match[1]) {
    throw new InputError('Use an ISO timestamp with a time zone.');
  }
  return ms;
}

function count(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InputError('Rate-limit counts must be nonnegative whole numbers.');
  }
  return Number(value);
}

function relativeReset(value, observed) {
  const parts = /^(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(value);
  if (!parts || !value) throw new InputError('OpenAI reset headers must contain a duration such as 6m0s.');
  const units = [86_400_000, 3_600_000, 60_000, 1000, 1];
  const ms = parts.slice(1).reduce((sum, amount, i) => sum + Number(amount ?? 0) * units[i], observed);
  const reset = new Date(ms);
  if (!Number.isFinite(reset.valueOf())) throw new InputError('OpenAI reset duration is out of range.');
  return reset.toISOString();
}

function parse(profile, input) {
  const names = supported.get(profile.provider);
  if (!names) throw new InputError('Choose an API-billed account for rate-limit observations.');
  if (typeof input?.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]{0,255}$/.test(input.model)) {
    throw new InputError('Enter the model ID from the API response.');
  }
  const observed = timestamp(input.observedAt);
  if (observed > Date.now() + 60_000) throw new InputError('Observation time is in the future.');
  if (!input.headers || typeof input.headers !== 'object' || Array.isArray(input.headers)) {
    throw new InputError('Send rate-limit headers as a JSON object.');
  }
  const rows = new Map();
  const seen = new Set();
  for (const [name, value] of Object.entries(input.headers)) {
    const key = name.toLowerCase();
    const descriptor = names.get(key);
    if (!descriptor || seen.has(key)) throw new InputError('Send only distinct supported rate-limit headers.');
    if (typeof value !== 'string' || !value.trim() || value.length > 128) {
      throw new InputError('Rate-limit header values must be short strings.');
    }
    seen.add(key);
    const { dimension, field } = descriptor;
    const row = rows.get(dimension) ?? {
      model: input.model, dimension, limit: null, remaining: null, resetAt: null,
      observedAt: new Date(observed).toISOString(),
    };
    if (field === 'reset') {
      row.resetAt = profile.provider === 'openai-api' ? relativeReset(value.trim(), observed)
        : new Date(timestamp(value.trim())).toISOString();
    } else row[field] = count(value.trim());
    rows.set(dimension, row);
  }
  if (!rows.size) throw new InputError('Include at least one supported rate-limit header.');
  return rows.values();
}

export function createObservations() {
  const entries = new Map();

  function forAccount(id, now = Date.now()) {
    const result = [];
    for (const entry of entries.values()) {
      // Keep a bounded timestamp watermark after expiry so late deliveries cannot revive older counts.
      if (entry.expires <= now) entry.row = null;
      if (entry.id === id && entry.row) result.push({ ...entry.row });
    }
    return result;
  }
  return {
    for: forAccount,
    record(profile, input) {
      for (const row of parse(profile, input)) {
        const key = JSON.stringify([profile.id, row.model, row.dimension]);
        const seen = Date.parse(row.observedAt);
        if (entries.get(key)?.seen >= seen) continue;
        entries.delete(key);
        entries.set(key, {
          id: profile.id, seen, row,
          // Without a provider reset time, show the dated observation for up to five minutes.
          expires: row.resetAt ? Date.parse(row.resetAt) : seen + 300_000,
        });
      }
      while (entries.size > 512) entries.delete(entries.keys().next().value);
      return forAccount(profile.id);
    },
    forget(id) {
      for (const [key, entry] of entries) if (entry.id === id) entries.delete(key);
    },
  };
}
