import type { Env } from '../env.ts';
import { getSecret } from '../lib/secrets.ts';
import { htmlToText, isHttpUrl, truncate, withTimeout } from '../lib/util.ts';
import { parseFeed } from './rss.ts';

export interface RawItem {
  url: string;
  title: string;
  text: string;
  published: string | null;
  author: string;
}

export interface SourceRow {
  id: string;
  name: string;
  type: 'rss' | 'hn_algolia' | 'brave_search' | 'manual';
  config: string;
  enabled: number;
  auto_send: number;
  form_policy: string;
  notes: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_count: number | null;
  next_run_at: string | null;
}

export interface AdapterInfo {
  type: SourceRow['type'];
  label: string;
  needs: string;
  limitations: string;
  configFields: { key: string; label: string; required: boolean }[];
}

export const ADAPTERS: AdapterInfo[] = [
  {
    type: 'rss',
    label: 'RSS / Atom feed',
    needs: 'A public feed URL that you are allowed to poll.',
    limitations: 'Only sees what the feed publishes. Some sites block cloud IPs or require login; those will show an HTTP error here.',
    configFields: [{ key: 'url', label: 'Feed URL', required: true }],
  },
  {
    type: 'hn_algolia',
    label: 'Hacker News (Algolia public API)',
    needs: 'Nothing. Uses the documented public HN Search API (hn.algolia.com/api).',
    limitations: 'Best used with the monthly "Freelancer? Seeking freelancer?" thread. Contact details are only what posters wrote publicly.',
    configFields: [
      { key: 'query', label: 'Search query', required: true },
      { key: 'story_title_contains', label: 'Only comments in stories whose title contains', required: false },
    ],
  },
  {
    type: 'brave_search',
    label: 'Brave Search API',
    needs: 'A Brave Search API key (Integrations → brave_search_api_key). Free monthly credit at time of writing; check your plan.',
    limitations: 'Returns search results, not verified listings. Each run uses 1 request per query.',
    configFields: [
      { key: 'query', label: 'Search query', required: true },
      { key: 'freshness', label: 'Freshness (pd, pw, pm)', required: false },
    ],
  },
  {
    type: 'manual',
    label: 'Manual entry',
    needs: 'Nothing. Leads you add by hand or by URL.',
    limitations: 'Not polled.',
    configFields: [],
  },
];

const UA = 'freelance-leads/0.1 (+single-owner lead tool; respects robots.txt)';

async function getText(env: Env, url: string, headers: Record<string, string> = {}): Promise<string> {
  const f = env.__fetch ?? fetch;
  const res = await withTimeout(f(url, { headers: { 'User-Agent': UA, Accept: '*/*', ...headers }, redirect: 'follow' }), 15_000, 'source fetch');
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
  const ct = res.headers.get('content-type') || '';
  if (/text\/html/i.test(ct) && !/xml|rss|atom/i.test(ct)) {
    const body = await res.text();
    if (/captcha|cf-challenge|access denied|just a moment/i.test(body.slice(0, 5000))) {
      throw new Error('Source returned a bot-check/login page; it does not allow automated access from here.');
    }
    return body;
  }
  return res.text();
}

export async function fetchSource(env: Env, src: SourceRow, maxItems: number, sinceIso: string | null): Promise<RawItem[]> {
  const cfg = JSON.parse(src.config || '{}') as Record<string, string>;
  switch (src.type) {
    case 'rss': {
      if (!isHttpUrl(cfg.url)) throw new Error('Feed URL is not configured');
      const xml = await getText(env, cfg.url, { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' });
      return parseFeed(xml, maxItems).map((i) => ({ url: i.link, title: i.title, text: i.description, published: i.published, author: i.author }));
    }
    case 'hn_algolia': {
      if (!cfg.query) throw new Error('Query is not configured');
      const since = sinceIso ? Math.floor(Date.parse(sinceIso) / 1000) : Math.floor(Date.now() / 1000) - 14 * 86400;
      const u = new URL('https://hn.algolia.com/api/v1/search_by_date');
      u.searchParams.set('query', cfg.query);
      u.searchParams.set('tags', 'comment');
      u.searchParams.set('numericFilters', `created_at_i>${since}`);
      u.searchParams.set('hitsPerPage', String(Math.min(maxItems * 3, 60)));
      const data = JSON.parse(await getText(env, u.toString(), { Accept: 'application/json' })) as {
        hits?: { objectID: string; comment_text?: string; story_title?: string; author?: string; created_at?: string }[];
      };
      const want = (cfg.story_title_contains || '').toLowerCase();
      return (data.hits ?? [])
        .filter((h) => !want || (h.story_title || '').toLowerCase().includes(want))
        .slice(0, maxItems)
        .map((h) => {
          const text = htmlToText(h.comment_text || '');
          return {
            url: `https://news.ycombinator.com/item?id=${encodeURIComponent(h.objectID)}`,
            title: truncate(text.split('\n')[0] || 'HN post', 140),
            text,
            published: h.created_at ?? null,
            author: h.author ?? '',
          };
        });
    }
    case 'brave_search': {
      if (!cfg.query) throw new Error('Query is not configured');
      const key = await getSecret(env, 'brave_search_api_key');
      if (!key) throw new Error('Brave Search API key not configured (Integrations)');
      const u = new URL('https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', cfg.query);
      u.searchParams.set('count', String(Math.min(maxItems, 20)));
      if (cfg.freshness) u.searchParams.set('freshness', cfg.freshness);
      const data = JSON.parse(await getText(env, u.toString(), { Accept: 'application/json', 'X-Subscription-Token': key })) as {
        web?: { results?: { title?: string; url?: string; description?: string; page_age?: string }[] };
      };
      return (data.web?.results ?? []).slice(0, maxItems).map((r) => ({
        url: r.url ?? '',
        title: htmlToText(r.title ?? ''),
        text: htmlToText(r.description ?? ''),
        published: r.page_age && Number.isFinite(Date.parse(r.page_age)) ? new Date(r.page_age).toISOString() : null,
        author: '',
      }));
    }
    case 'manual':
      return [];
  }
}

export const PRESET_SOURCES = [
  {
    name: 'HN: Seeking freelancer (monthly thread)',
    type: 'hn_algolia' as const,
    config: { query: 'SEEKING FREELANCER', story_title_contains: 'freelancer? seeking freelancer' },
    notes: 'Public HN API. Posters choose what contact info to share.',
  },
  {
    name: 'Example RSS feed (edit URL)',
    type: 'rss' as const,
    config: { url: '' },
    notes: 'Paste a public job/project feed you are allowed to poll. Upwork removed its public RSS feeds in 2024.',
  },
];
