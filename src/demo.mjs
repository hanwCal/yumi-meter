// All sample values are synthetic. Anchor reset clocks at startup so refreshing
// the page or re-reading a provider does not push its reset farther into the future.
const started = new Date();
const resetAfter = (minutes) => new Date(started.valueOf() + minutes * 60_000).toISOString();

export const demoProfiles = [
  { id: 'demo-codex-studio', label: 'Studio', provider: 'codex' },
  { id: 'demo-claude-personal', label: 'Personal', provider: 'claude' },
  { id: 'demo-openai-lab', label: 'Lab', provider: 'openai-api', keyEnv: 'LAB_OPENAI_ADMIN_KEY' },
];

export async function readDemo(profile) {
  if (profile.provider === 'codex') {
    return {
      plan: 'plus',
      windows: [
        { id: 'codex/primary', label: 'Codex · 5 hours', usedPercent: 32, minutes: 300, resetAt: resetAfter(87) },
        { id: 'codex/secondary', label: 'Codex · 7 days', usedPercent: 61, minutes: 10080, resetAt: resetAfter(3930) },
      ],
    };
  }
  if (profile.provider === 'claude') {
    return {
      plan: 'max',
      windows: [
        { id: 'session', label: 'Session', usedPercent: 74, minutes: 300, resetAt: resetAfter(135) },
        { id: 'weekly_all', label: 'Weekly · all models', usedPercent: 43, minutes: 10080, resetAt: resetAfter(6510) },
        { id: 'weekly_scoped/Sonnet', label: 'Weekly · Sonnet', usedPercent: 18, minutes: 10080, resetAt: resetAfter(6510) },
      ],
    };
  }
  if (profile.provider === 'openai-api' || profile.provider === 'anthropic-api') {
    const year = started.getUTCFullYear();
    const month = started.getUTCMonth();
    return {
      plan: 'API billing',
      windows: [],
      spend: [{ currency: 'USD', amount: profile.provider === 'openai-api' ? 42.78 : 26.14 }],
      apiUsage: { inputTokens: 2_340_500, outputTokens: 128_940, requests: 317 },
      rateLimits: profile.provider === 'anthropic-api' || profile.projectId ? [{
        label: 'Demo model', limits: [{ label: 'Requests per minute', value: 200 }],
      }] : [],
      periodStart: new Date(Date.UTC(year, month, 1)).toISOString(),
      periodEnd: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
    };
  }
  throw new Error('Unknown demo provider.');
}
