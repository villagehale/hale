import { type AuthorizedSignupPlanResume, type Database, schema } from '@hale/db';
import { and, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  BROWSER_USE_API_BASE,
  BROWSER_USE_API_KEY_ENV,
  BrowserUseApiError,
  type FetchLike,
} from './client';

/**
 * Browsers Hale still means to be running (VIL-901).
 *
 * Kept: a submitting signup or paying plan (the run is live, even after its
 * lease); a paying hand-off whose holdExpiresAt is still ahead; a submitting
 * takeover whose link has not expired and has not lapsed, or a done takeover
 * the next sweep resumes; an unconsumed login link that has not expired; a
 * watch target whose live_until is still ahead.
 *
 * Not kept: provider_watch_readings.browser_id (a finished run's record) and
 * browser_use_spend.session_id (a finished run whose cost was unread). Keeping
 * those would leave a browser billing.
 */
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export interface CloudBrowser {
  id: string;
  status: string;
  agentSessionId: string | null;
}

export interface BrowserOwner {
  browserId: string | null;
  sessionId: string | null;
  /** `live` has no expiry. `hold` is kept only while `holdUntil` is ahead of now. */
  kind: 'live' | 'hold';
  holdUntil: Date | null;
}

export interface ReapResult {
  stopped: number;
  kept: number;
  stopFailed: number;
  skipped: 'not_configured' | null;
  /** `failed` means the active list could not be read, so nothing was stopped. */
  list: 'ok' | 'failed';
}

export interface BrowserUseReapApi {
  listActive(): Promise<CloudBrowser[]>;
  /** `missing` is a 404: the browser is already not billing. */
  stop(browserId: string): Promise<'stopped' | 'missing'>;
}

function idOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function parseTime(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function owned(
  browserId: string | null,
  sessionId: string | null,
  kind: BrowserOwner['kind'],
  holdUntil: Date | null,
): BrowserOwner {
  return { browserId, sessionId, kind, holdUntil };
}

/** One plan_resume row, or null when that row does not own a browser right now. */
export function ownerFromResume(
  status: string,
  resume: AuthorizedSignupPlanResume,
  now: Date,
): BrowserOwner | null {
  const browserId = idOrNull(resume.browserId);
  const sessionId = idOrNull(resume.sessionId);
  if (!browserId && !sessionId) return null;

  if (resume.phase === 'signup') {
    if (status !== 'submitting') return null;
    return owned(browserId, sessionId, 'live', null);
  }

  if (resume.phase === 'paying') {
    if (status === 'submitting') return owned(browserId, sessionId, 'live', null);
    const holdUntil = parseTime(resume.holdExpiresAt);
    if (holdUntil && holdUntil.getTime() > now.getTime()) {
      return owned(browserId, sessionId, 'hold', holdUntil);
    }
    return null;
  }

  // The run has stopped. The parent holds the browser until the link expires.
  // A done token is the same browser the next sweep resumes, while the plan
  // is still submitting. A lapse means the hold is over.
  if (resume.lapsedAt) return null;
  if (status === 'submitting' && resume.doneAt) return owned(browserId, sessionId, 'live', null);
  if (status !== 'submitting') return null;
  const holdUntil = parseTime(resume.expiresAt);
  if (holdUntil && holdUntil.getTime() > now.getTime()) {
    return owned(browserId, sessionId, 'hold', holdUntil);
  }
  return null;
}

export function browserIsOwned(
  browser: CloudBrowser,
  owners: readonly BrowserOwner[],
  now: Date,
): boolean {
  for (const owner of owners) {
    const matches =
      (owner.browserId !== null && owner.browserId === browser.id) ||
      (owner.sessionId !== null &&
        owner.sessionId === browser.agentSessionId &&
        browser.agentSessionId !== null);
    if (!matches) continue;
    if (owner.kind === 'live') return true;
    if (owner.holdUntil && owner.holdUntil.getTime() > now.getTime()) return true;
  }
  return false;
}

async function loadBrowserOwners(database: Database, now: Date): Promise<BrowserOwner[]> {
  const offers = await database
    .select({
      status: schema.authorizedSignupOffers.status,
      planResume: schema.authorizedSignupOffers.planResume,
    })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        isNotNull(schema.authorizedSignupOffers.planResume),
        or(
          eq(schema.authorizedSignupOffers.status, 'submitting'),
          sql`${schema.authorizedSignupOffers.planResume}->>'phase' = 'paying'`,
        ),
      ),
    );
  const owners: BrowserOwner[] = [];
  for (const offer of offers) {
    if (!offer.planResume) continue;
    const owner = ownerFromResume(offer.status, offer.planResume, now);
    if (owner) owners.push(owner);
  }

  const links = await database
    .select({
      browserId: schema.providerLoginLinks.browserId,
      expiresAt: schema.providerLoginLinks.expiresAt,
    })
    .from(schema.providerLoginLinks)
    .where(
      and(
        isNull(schema.providerLoginLinks.consumedAt),
        isNotNull(schema.providerLoginLinks.browserId),
        gt(schema.providerLoginLinks.expiresAt, now),
      ),
    );
  for (const link of links) {
    const browserId = idOrNull(link.browserId);
    if (!browserId) continue;
    owners.push(owned(browserId, null, 'hold', link.expiresAt));
  }

  const watches = await database
    .select({
      liveBrowserId: schema.providerWatchTargets.liveBrowserId,
      liveSessionId: schema.providerWatchTargets.liveSessionId,
      liveUntil: schema.providerWatchTargets.liveUntil,
    })
    .from(schema.providerWatchTargets)
    .where(gt(schema.providerWatchTargets.liveUntil, now));
  for (const watch of watches) {
    const browserId = idOrNull(watch.liveBrowserId);
    const sessionId = idOrNull(watch.liveSessionId);
    if (!browserId && !sessionId) continue;
    if (!watch.liveUntil) continue;
    owners.push(owned(browserId, sessionId, 'hold', watch.liveUntil));
  }
  return owners;
}

export function browserUseReapApi(options: {
  apiKey: string;
  fetch: FetchLike;
  baseUrl?: string;
}): BrowserUseReapApi {
  const base = (options.baseUrl ?? BROWSER_USE_API_BASE).replace(/\/+$/, '');
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await options.fetch(`${base}${path}`, {
      method,
      headers: {
        'X-Browser-Use-API-Key': options.apiKey,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new BrowserUseApiError(response.status, path.split('?')[0] ?? path);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  };
  const id = (value: string) => encodeURIComponent(value);
  return {
    async listActive() {
      const items: CloudBrowser[] = [];
      const seen = new Set<string>();
      for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber += 1) {
        const query = new URLSearchParams({
          filterBy: 'active',
          pageSize: String(PAGE_SIZE),
          pageNumber: String(pageNumber),
        });
        const page = await call<{
          items?: Array<{ id?: unknown; status?: unknown; agentSessionId?: unknown }>;
          totalItems?: unknown;
        }>('GET', `/browsers?${query.toString()}`);
        const batch = page.items ?? [];
        let fresh = 0;
        for (const item of batch) {
          if (typeof item.id !== 'string' || item.id.length === 0 || seen.has(item.id)) continue;
          seen.add(item.id);
          fresh += 1;
          items.push({
            id: item.id,
            status: typeof item.status === 'string' ? item.status : '',
            agentSessionId: typeof item.agentSessionId === 'string' ? item.agentSessionId : null,
          });
        }
        const total = typeof page.totalItems === 'number' ? page.totalItems : items.length;
        if (fresh === 0 || items.length >= total) break;
      }
      return items;
    },
    async stop(browserId) {
      try {
        await call('PATCH', `/browsers/${id(browserId)}`, { action: 'stop' });
        return 'stopped';
      } catch (error) {
        if (error instanceof BrowserUseApiError && error.status === 404) return 'missing';
        throw error;
      }
    },
  };
}

export function browserUseReapApiFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): BrowserUseReapApi | null {
  const apiKey = (env[BROWSER_USE_API_KEY_ENV] ?? '').trim();
  if (!apiKey) return null;
  return browserUseReapApi({ apiKey, fetch: fetchImpl });
}

/**
 * Stops every active Cloud browser Hale does not still own. Idempotent: a 404
 * is already not billing. A list failure stops nothing. Counts only — no
 * browser id, family id, URL, or key.
 */
export async function reapOrphanBrowsers(
  database: Database,
  api: BrowserUseReapApi | null,
  now: Date = new Date(),
): Promise<ReapResult> {
  if (!api) {
    console.info({ skipped: 'not_configured', stopped: 0 }, 'browser use reap');
    return { stopped: 0, kept: 0, stopFailed: 0, skipped: 'not_configured', list: 'ok' };
  }
  let browsers: CloudBrowser[];
  try {
    browsers = await api.listActive();
  } catch (error) {
    console.info(
      {
        stopped: 0,
        kept: 0,
        stopFailed: 0,
        list: 'failed',
        error: error instanceof Error ? error.name : 'unknown',
      },
      'browser use reap',
    );
    return { stopped: 0, kept: 0, stopFailed: 0, skipped: null, list: 'failed' };
  }
  // Reload before each stop so a watch that recorded its browser while this
  // list was in flight is not killed.
  let owners = await loadBrowserOwners(database, now);
  let stopped = 0;
  let kept = 0;
  let stopFailed = 0;
  for (const browser of browsers) {
    if (browser.status !== 'active') continue;
    if (browserIsOwned(browser, owners, now)) {
      kept += 1;
      continue;
    }
    owners = await loadBrowserOwners(database, now);
    if (browserIsOwned(browser, owners, now)) {
      kept += 1;
      continue;
    }
    try {
      await api.stop(browser.id);
      stopped += 1;
    } catch (error) {
      stopFailed += 1;
      console.warn(
        { error: error instanceof Error ? error.name : 'unknown' },
        'browser use reap: stop failed',
      );
    }
  }
  console.info({ stopped, kept, stopFailed }, 'browser use reap');
  return { stopped, kept, stopFailed, skipped: null, list: 'ok' };
}
