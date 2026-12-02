import { fetchPages } from './api-pages.mjs';

const openaiLimits = {
  max_requests_per_1_minute: 'Requests per minute',
  max_tokens_per_1_minute: 'Tokens per minute',
  max_requests_per_1_day: 'Requests per day',
  max_images_per_1_minute: 'Images per minute',
  max_audio_megabytes_per_1_minute: 'Audio MB per minute',
  batch_1_day_max_input_tokens: 'Batch input tokens per day',
};

function nameOf(type) {
  if (typeof type !== 'string' || !type.length) throw new Error('The provider returned an unnamed rate limit.');
  return type[0].toUpperCase() + type.slice(1).replaceAll('_', ' ');
}

function readLimits(rows, isOpenAI) {
  return rows.map(row => {
    let label, limits;
    if (isOpenAI) {
      label = row?.model;
      limits = Object.entries(openaiLimits).filter(([key]) => row?.[key] != null)
        .map(([key, label]) => ({ label, value: row[key] }));
    } else {
      label = row?.group?.display_name || nameOf(row?.group?.type);
      if (!Array.isArray(row?.limits)) throw new Error('Anthropic returned an incomplete rate limit.');
      limits = row.limits.map(limit => ({ label: nameOf(limit?.type), value: limit.value }));
    }
    if (typeof label !== 'string' || !label.length || !limits.length ||
        limits.some(limit => !Number.isFinite(limit.value) || limit.value < 0)) {
      throw new Error('The provider returned an incomplete rate limit.');
    }
    return { label, limits };
  });
}

function readSpend(rows, isOpenAI) {
  const totals = new Map();
  for (const row of rows) {
    let amount, currency;
    if (isOpenAI) {
      amount = row?.amount?.value;
      currency = row?.amount?.currency;
    } else {
      const cost = row?.cost;
      // Anthropic reports discounted, pre-credit costs as decimal USD cents.
      if (cost?.currency !== 'USD' || typeof cost.amount !== 'string' ||
          !/^-?\d+(\.\d+)?$/.test(cost.amount)) throw new Error('Anthropic returned an incomplete cost amount.');
      amount = Number(cost.amount) / 100;
      currency = cost.currency;
    }
    if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency) || !Number.isFinite(amount)) {
      throw new Error('The provider returned an incomplete cost amount.');
    }
    const code = currency.toUpperCase();
    totals.set(code, (totals.get(code) ?? 0) + amount);
  }
  return Array.from(totals, ([currency, amount]) => ({ amount, currency }));
}

function readUsage(rows, isOpenAI) {
  const usage = { inputTokens: 0, outputTokens: 0, requests: 0 };
  for (const row of rows) {
    const meter = isOpenAI ? row : row?.usage;
    const output = meter?.output_tokens;
    const counted = isOpenAI ? meter?.input_tokens : meter?.total_tokens;
    const requests = isOpenAI ? meter?.num_model_requests : meter?.requests;
    if (![counted, output, requests].every(value => Number.isSafeInteger(value) && value >= 0) ||
        (!isOpenAI && counted < output)) {
      throw new Error('The provider returned incomplete token usage.');
    }
    // Both include cache reads and writes. Anthropic's total also includes output.
    usage.inputTokens += isOpenAI ? counted : counted - output;
    usage.outputTokens += output;
    usage.requests += requests;
  }
  return usage;
}

export async function readApiSpend(profile) {
  const isOpenAI = profile.provider === 'openai-api';
  if (!isOpenAI && profile.provider !== 'anthropic-api') throw new Error('Unknown API billing provider.');
  const key = typeof profile.keyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(profile.keyEnv)
    ? process.env[profile.keyEnv] : undefined;
  if (!key) throw new Error('Set the configured admin key environment variable to read API reports.');
  if (profile.projectId != null && (!isOpenAI || !/^proj[-_][A-Za-z0-9_-]+$/.test(profile.projectId))) {
    throw new Error('A valid OpenAI API project ID is required for a project filter.');
  }

  const now = new Date(Date.now());
  const month = now.getUTCMonth();
  const year = now.getUTCFullYear();
  const start = new Date(Date.UTC(year, month, 1));
  const result = {
    plan: 'API billing', windows: [], spend: [], apiUsage: null, rateLimits: [],
    periodStart: start.toISOString(), periodEnd: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
  const labels = ['Spend', 'Token usage'];
  const sections = ['cost', 'usage'];
  if (!isOpenAI || profile.projectId != null) {
    sections.push('limits');
    labels.push('Rate limits');
  }
  const outcomes = await Promise.allSettled(sections.map(async section => {
    const { rows, refreshedAt } = await fetchPages(section, { isOpenAI, key, projectId: profile.projectId, now, start });
    if (section === 'limits') return { rateLimits: readLimits(rows, isOpenAI) };
    if (section === 'cost') {
      const cost = { spend: readSpend(rows, isOpenAI) };
      if (refreshedAt) cost.dataRefreshedAt = refreshedAt;
      return cost;
    }
    const usage = { apiUsage: readUsage(rows, isOpenAI) };
    if (refreshedAt) usage.usageRefreshedAt = refreshedAt;
    return usage;
  }));
  const notes = [];
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status === 'fulfilled') Object.assign(result, outcome.value);
    else notes.push(labels[index] + ' unavailable. ' + outcome.reason.message);
  }
  if (notes.length === outcomes.length) throw new Error(notes.join(' '));
  if (notes.length) result.notes = notes;
  return result;
}
