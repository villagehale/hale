import { type AuthorizedSignupPlanResume, type Database, schema } from '@hale/db';
import { isNotNull, or } from 'drizzle-orm';
import { pageOps } from '~/lib/monitoring/failure-page';
import {
  BROWSER_USE_API_BASE,
  BROWSER_USE_API_KEY_ENV,
  BrowserUseApiError,
  type FetchLike,
} from './client';

/**
 * Browsers Hale still means to be running (VIL-901).
 *
 * Kept: a submitting signup; a paying plan whose hold is still ahead, or a
 * submitting payment within {@link PAYING_ACTIVITY_WINDOW_MS} of its last
 * activity; a submitting takeover whose link has not expired and has not
 * lapsed, or a done takeover the next sweep resumes; an unconsumed login link
 * that has not expired; a watch target whose live_until is still ahead.
 *
 * A submitting payment past that window is stopped and paged the same way an
 * unknown charge is (`registration_payment_unverified`). Keeping it for as
 * long as the row stayed `submitting` left the browser billing.
 *
 * Prod, Preview, and local tests share one Browser Use key and not one
 * database. v4 `metadata` exists on `POST /browsers` only. `POST /runs`, which
 * is how Hale creates every browser, has no metadata, tags, name, or project,
 * and renaming a session does not show up on the browser list. A browser this
 * database has never stored is stopped only once it is older than the 4-hour
 * browser lifetime, so a Preview or test browser is not cut off mid-run.
 *
 * Not a keep: provider_watch_readings.browser_id and browser_use_spend.session_id.
 * They do mark the browser as this database's, so it is stopped now rather than
 * waiting out the age.
 */
/**
 * Browser Use caps a browser at 4 hours (`keepAlive` maximum 14400, and the
 * browser lifetime). Longer than Hale's longest hold (a 30-minute login link,
 * a 15-minute checkout keep-alive). A browser this database has never seen is
 * left alone until it is strictly older than this.
 */
export const UNTRACKED_BROWSER_MIN_AGE_MS = 4 * 60 * 60 * 1000;

/** How long a submitting payment may outlive its last activity before it is an orphan. */
export const PAYING_ACTIVITY_WINDOW_MS = 30 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export interface CloudBrowser {
  id: string;
  status: string;
  agentSessionId: string | null;
  /** When Browser Use started it. Null when the list row did not say. */
  startedAt: Date | null;
}

/** Ids this database has stored. Not the same as still owning the browser. */
export interface BrowserKnown {
  browserIds: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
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
  /** Active, and either too young to be someone else's browser or the list gave no start time. */
  deferred: number;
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

function latestDate(...dates: Array<Date | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const date of dates) {
    if (!date) continue;
    if (!best || date.getTime() > best.getTime()) best = date;
  }
  return best;
}

function emptyKnown(): { browserIds: Set<string>; sessionIds: Set<string> } {
  return { browserIds: new Set(), sessionIds: new Set() };
}

function remember(
  known: { browserIds: Set<string>; sessionIds: Set<string> },
  browserId: string | null,
  sessionId: string | null,
): void {
  if (browserId) known.browserIds.add(browserId);
  if (sessionId) known.sessionIds.add(sessionId);
}

function owned(
  browserId: string | null,
  sessionId: string | null,
  kind: BrowserOwner['kind'],
  holdUntil: Date | null,
): BrowserOwner {
  return { browserId, sessionId, kind, holdUntil };
}

/**
 * One plan_resume row, or null when that row does not own a browser right now.
 * `activityAt` is the later of the offer's update and its plan lease: a
 * submitting payment with no hold still ahead is kept only for
 * {@link PAYING_ACTIVITY_WINDOW_MS} after the later of that and the hold.
 */
export function ownerFromResume(
  status: string,
  resume: AuthorizedSignupPlanResume,
  now: Date,
  activityAt: Date | null = null,
): BrowserOwner | null {
  const browserId = idOrNull(resume.browserId);
  const sessionId = idOrNull(resume.sessionId);
  if (!browserId && !sessionId) return null;

  if (resume.phase === 'signup') {
    if (status !== 'submitting') return null;
    return owned(browserId, sessionId, 'live', null);
  }

  if (resume.phase === 'paying') {
    const holdUntil = parseTime(resume.holdExpiresAt);
    if (holdUntil && holdUntil.getTime() > now.getTime()) {
      return owned(browserId, sessionId, 'hold', holdUntil);
    }
    if (status === 'submitting') {
      const last = latestDate(holdUntil, activityAt);
      if (last) {
        const until = new Date(last.getTime() + PAYING_ACTIVITY_WINDOW_MS);
        if (until.getTime() > now.getTime()) return owned(browserId, sessionId, 'hold', until);
      }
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

/**
 * `stop` is this database's browser and Hale is done with it, or a browser no
 * database here has stored that has outlived the 4-hour lifetime. `defer` is
 * a browser that may belong to Preview or a test. `keep` is still in use.
 */
export function browserReapAction(
  browser: CloudBrowser,
  owners: readonly BrowserOwner[],
  known: BrowserKnown,
  now: Date,
): 'keep' | 'stop' | 'defer' {
  if (browser.status !== 'active') return 'defer';
  if (browserIsOwned(browser, owners, now)) return 'keep';
  const tracked =
    known.browserIds.has(browser.id) ||
    (browser.agentSessionId !== null && known.sessionIds.has(browser.agentSessionId));
  if (tracked) return 'stop';
  if (!browser.startedAt) return 'defer';
  if (now.getTime() - browser.startedAt.getTime() > UNTRACKED_BROWSER_MIN_AGE_MS) return 'stop';
  return 'defer';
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

interface UnverifiedPayment {
  offerId: string;
  browserId: string | null;
  sessionId: string | null;
}

interface Ownership {
  owners: BrowserOwner[];
  known: { browserIds: Set<string>; sessionIds: Set<string> };
  unverified: UnverifiedPayment[];
}

async function loadOwnership(database: Database, now: Date): Promise<Ownership> {
  const known = emptyKnown();
  const owners: BrowserOwner[] = [];
  const unverified: UnverifiedPayment[] = [];

  const offers = await database
    .select({
      id: schema.authorizedSignupOffers.id,
      status: schema.authorizedSignupOffers.status,
      planResume: schema.authorizedSignupOffers.planResume,
      updatedAt: schema.authorizedSignupOffers.updatedAt,
      planLeaseUntil: schema.authorizedSignupOffers.planLeaseUntil,
    })
    .from(schema.authorizedSignupOffers)
    .where(isNotNull(schema.authorizedSignupOffers.planResume));
  for (const offer of offers) {
    if (!offer.planResume) continue;
    const browserId = idOrNull(offer.planResume.browserId);
    const sessionId = idOrNull(offer.planResume.sessionId);
    remember(known, browserId, sessionId);
    const activityAt = latestDate(offer.updatedAt, offer.planLeaseUntil);
    const owner = ownerFromResume(offer.status, offer.planResume, now, activityAt);
    if (owner) owners.push(owner);
    else if (offer.status === 'submitting' && offer.planResume.phase === 'paying') {
      unverified.push({ offerId: offer.id, browserId, sessionId });
    }
  }

  const links = await database
    .select({
      browserId: schema.providerLoginLinks.browserId,
      expiresAt: schema.providerLoginLinks.expiresAt,
      consumedAt: schema.providerLoginLinks.consumedAt,
    })
    .from(schema.providerLoginLinks)
    .where(isNotNull(schema.providerLoginLinks.browserId));
  for (const link of links) {
    const browserId = idOrNull(link.browserId);
    if (!browserId) continue;
    remember(known, browserId, null);
    if (!link.consumedAt && link.expiresAt.getTime() > now.getTime()) {
      owners.push(owned(browserId, null, 'hold', link.expiresAt));
    }
  }

  const watches = await database
    .select({
      liveBrowserId: schema.providerWatchTargets.liveBrowserId,
      liveSessionId: schema.providerWatchTargets.liveSessionId,
      liveUntil: schema.providerWatchTargets.liveUntil,
    })
    .from(schema.providerWatchTargets)
    .where(
      or(
        isNotNull(schema.providerWatchTargets.liveBrowserId),
        isNotNull(schema.providerWatchTargets.liveSessionId),
      ),
    );
  for (const watch of watches) {
    const browserId = idOrNull(watch.liveBrowserId);
    const sessionId = idOrNull(watch.liveSessionId);
    remember(known, browserId, sessionId);
    if (watch.liveUntil && watch.liveUntil.getTime() > now.getTime()) {
      owners.push(owned(browserId, sessionId, 'hold', watch.liveUntil));
    }
  }

  const readings = await database
    .select({
      browserId: schema.providerWatchReadings.browserId,
      sessionId: schema.providerWatchReadings.sessionId,
    })
    .from(schema.providerWatchReadings)
    .where(
      or(
        isNotNull(schema.providerWatchReadings.browserId),
        isNotNull(schema.providerWatchReadings.sessionId),
      ),
    );
  for (const reading of readings)
    remember(known, idOrNull(reading.browserId), idOrNull(reading.sessionId));

  const spend = await database
    .select({ sessionId: schema.browserUseSpend.sessionId })
    .from(schema.browserUseSpend)
    .where(isNotNull(schema.browserUseSpend.sessionId));
  for (const row of spend) remember(known, null, idOrNull(row.sessionId));

  return { owners, known, unverified };
}

function paymentFor(
  browser: CloudBrowser,
  payments: readonly UnverifiedPayment[],
): UnverifiedPayment | null {
  for (const payment of payments) {
    if (payment.browserId !== null && payment.browserId === browser.id) return payment;
    if (
      payment.sessionId !== null &&
      browser.agentSessionId !== null &&
      payment.sessionId === browser.agentSessionId
    ) {
      return payment;
    }
  }
  return null;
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
          items?: Array<{
            id?: unknown;
            status?: unknown;
            agentSessionId?: unknown;
            startedAt?: unknown;
          }>;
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
            startedAt: typeof item.startedAt === 'string' ? parseTime(item.startedAt) : null,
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

const NONE: ReapResult = {
  stopped: 0,
  kept: 0,
  deferred: 0,
  stopFailed: 0,
  skipped: null,
  list: 'ok',
};

async function pageUnverifiedPayment(database: Database, offerId: string): Promise<void> {
  await pageOps(database, { site: 'registration_payment_unverified', facts: {}, ref: offerId });
}

/**
 * Stops every active Cloud browser Hale does not still own. Idempotent: a 404
 * is already not billing. A list failure stops nothing. A browser this
 * database has never stored is stopped only once it is older than the 4-hour
 * lifetime. Counts only — no browser id, family id, URL, or key.
 */
export async function reapOrphanBrowsers(
  database: Database,
  api: BrowserUseReapApi | null,
  now: Date = new Date(),
  page: (database: Database, offerId: string) => Promise<void> = pageUnverifiedPayment,
): Promise<ReapResult> {
  if (!api) {
    console.info({ skipped: 'not_configured', stopped: 0 }, 'browser use reap');
    return { ...NONE, skipped: 'not_configured' };
  }
  let browsers: CloudBrowser[];
  try {
    browsers = await api.listActive();
  } catch (error) {
    console.info(
      {
        stopped: 0,
        kept: 0,
        deferred: 0,
        stopFailed: 0,
        list: 'failed',
        error: error instanceof Error ? error.name : 'unknown',
      },
      'browser use reap',
    );
    return { ...NONE, list: 'failed' };
  }
  // Reload before each stop so a watch that recorded its browser while this
  // list was in flight is not killed.
  let book = await loadOwnership(database, now);
  let stopped = 0;
  let kept = 0;
  let deferred = 0;
  let stopFailed = 0;
  for (const browser of browsers) {
    if (browser.status !== 'active') continue;
    let action = browserReapAction(browser, book.owners, book.known, now);
    if (action !== 'stop') {
      if (action === 'keep') kept += 1;
      else deferred += 1;
      continue;
    }
    book = await loadOwnership(database, now);
    action = browserReapAction(browser, book.owners, book.known, now);
    if (action !== 'stop') {
      if (action === 'keep') kept += 1;
      else deferred += 1;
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
    const payment = paymentFor(browser, book.unverified);
    if (!payment) continue;
    try {
      await page(database, payment.offerId);
    } catch (error) {
      console.warn(
        { error: error instanceof Error ? error.name : 'unknown' },
        'browser use reap: page failed',
      );
    }
  }
  console.info({ stopped, kept, deferred, stopFailed }, 'browser use reap');
  return { stopped, kept, deferred, stopFailed, skipped: null, list: 'ok' };
}
