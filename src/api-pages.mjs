// Each report is requested directly from its provider with its own deadline.
export async function fetchPages(section, { isOpenAI, key, projectId, now, start }) {
  const provider = isOpenAI ? 'OpenAI' : 'Anthropic';
  const isLimits = section === 'limits';
  const origin = isOpenAI ? 'https://api.openai.com' : 'https://api.anthropic.com';
  let path;
  if (isOpenAI) {
    path = isLimits ? '/v1/organization/projects/' + encodeURIComponent(projectId) + '/rate_limits'
      : section === 'cost' ? '/v1/organization/costs' : '/v1/organization/usage/completions';
  } else {
    path = isLimits ? '/v1/organizations/rate_limits' : '/v1/organizations/analytics/' + section;
  }
  const url = new URL(path, origin);
  const headers = isOpenAI ? { Authorization: 'Bearer ' + key }
    : { 'x-api-key': key, 'anthropic-version': '2026-10-21' };
  if (!isLimits && isOpenAI) {
    const endSeconds = Math.floor(now.valueOf() / 1000);
    if (endSeconds === start.valueOf() / 1000) return { rows: [], refreshedAt: null };
    url.searchParams.set('start_time', String(start.valueOf() / 1000));
    url.searchParams.set('end_time', String(endSeconds));
    url.searchParams.set('bucket_width', '1d');
    url.searchParams.set('limit', '31');
    if (projectId) url.searchParams.set('project_ids', projectId);
  } else if (!isLimits) {
    // Unbucketed Analytics rounds both ends to the hour.
    if (now.valueOf() - start.valueOf() < 3_600_000) {
      throw new Error('Anthropic has not published a report for this period yet.');
    }
    url.searchParams.set('starting_at', start.toISOString());
    url.searchParams.set('ending_at', now.toISOString());
    headers['anthropic-beta'] = 'analytics-usage-cost-2026-08-24';
  }

  const rows = [];
  let oldestRefresh = Infinity;
  const cursors = new Set();
  const signal = AbortSignal.timeout(15_000);
  while (true) {
    const response = await fetch(url, { headers, signal, redirect: 'error' }).catch(() => {
      throw new Error(provider + ' could not be reached.');
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error(provider + ' rejected the credential. Check organization admin access.');
      }
      throw new Error(provider + ' request failed (HTTP ' + response.status + ').');
    }
    const page = await response.json().catch(() => {
      throw new Error(provider + ' returned an unreadable report.');
    });
    if (!Array.isArray(page?.data)) throw new Error(provider + ' returned an incomplete report.');
    if (!isLimits && isOpenAI) {
      for (const bucket of page.data) {
        if (!Array.isArray(bucket?.results)) throw new Error('OpenAI returned an incomplete bucket.');
        rows.push(...bucket.results);
      }
    } else {
      if (!isLimits) {
        if (page.data_refreshed_at === null && !page.data.length) {
          throw new Error('Anthropic has not published a report for this period yet.');
        }
        const stamp = typeof page.data_refreshed_at === 'string' ? Date.parse(page.data_refreshed_at) : NaN;
        if (!Number.isFinite(stamp)) throw new Error('Anthropic returned an incomplete report.');
        oldestRefresh = Math.min(oldestRefresh, stamp);
      }
      rows.push(...page.data);
    }

    // Anthropic rate limits has just next_page; OpenAI project rate limits uses after/last_id.
    if (isLimits && !isOpenAI) {
      if (page.next_page === null) break;
    } else {
      if (typeof page.has_more !== 'boolean') throw new Error(provider + ' returned an incomplete report.');
      if (!page.has_more) break;
    }
    const projectLimits = isLimits && isOpenAI;
    const cursor = projectLimits ? page.last_id ?? page.data.at(-1)?.id : page.next_page;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) {
      throw new Error(provider + ' returned an invalid report cursor.');
    }
    cursors.add(cursor);
    url.searchParams.set(projectLimits ? 'after' : 'page', cursor);
  }
  const refreshedAt = Number.isFinite(oldestRefresh) ? new Date(oldestRefresh).toISOString() : null;
  return { rows, refreshedAt };
}
