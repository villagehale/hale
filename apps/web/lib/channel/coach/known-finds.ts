import { type Database, schema } from '@hale/db';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import type { ActivityPick } from '~/lib/channel/activity/lane';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { isUnreadableIntakeBlob, loadFamilyFindPages } from '~/lib/channel/intake/session';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { activeNetDetailRef } from '~/lib/signup/activenet-detail';
import { registrationUrlAllowed } from '~/lib/signup/url';
import { recordActivityOffers } from '~/lib/village/live';

/**
 * A class Hale already found or offered. The URL stays on the tool ledger.
 * The model sees the ref and, when the page is a provider activity, the item id.
 */
export interface KnownFind {
  title: string;
  url: string;
  ref: string;
  providerItemId: string | null;
}

export interface KnownFindPage {
  title: string;
  url: string;
}

const FIND_REF = /^link-[0-9a-f]{6}$/;
const PROVIDER_ITEM = /^\d{1,12}$/;
const HISTORY_LIMIT = 24;
const ACTIVE_NET_SUFFIX = '.activecommunities.com';
const TENANT = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const ACTIVITY_ID = String.raw`\d{1,12}`;
/** Detail pages signup already reads, and the catalog pages Hale's own search returns. */
const ACTIVITY_PATHS = [
  new RegExp(`^/(${TENANT})/activity/search/detail/(${ACTIVITY_ID})/?$`, 'i'),
  new RegExp(`^/(${TENANT})/activity/detail/(${ACTIVITY_ID})/?$`, 'i'),
  new RegExp(`^/(${TENANT})/Activity_Search/(${ACTIVITY_ID})/?$`, 'i'),
  new RegExp(
    `^/(${TENANT})/Activity_Search/[A-Za-z0-9][A-Za-z0-9._-]{0,200}/(${ACTIVITY_ID})/?$`,
    'i',
  ),
];

interface ActiveNetActivity {
  host: string;
  org: string;
  activityId: string;
}

/** An ActiveNet activity page Hale found or the parent pasted, including a catalog slug. */
function activeNetActivityFromUrl(raw: string): ActiveNetActivity | null {
  const allowed = registrationUrlAllowed(raw);
  if (!allowed.ok) return null;
  let url: URL;
  try {
    url = new URL(allowed.href);
  } catch {
    return null;
  }
  if (url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(ACTIVE_NET_SUFFIX) || host === ACTIVE_NET_SUFFIX.slice(1)) return null;
  for (const path of ACTIVITY_PATHS) {
    const match = path.exec(url.pathname);
    const org = match?.[1]?.toLowerCase();
    const activityId = match?.[2];
    if (org && activityId) return { host, org, activityId };
  }
  return null;
}

/** The provider activity id on an ActiveNet page Hale already holds, or null. */
export function providerItemIdFromUrl(url: string): string | null {
  return activeNetActivityFromUrl(url)?.activityId ?? null;
}

/**
 * Toronto's public catalog is `ca.apm.activecommunities.com`. The activity REST
 * API and the detail page signup reads live on `anc.ca.apm.activecommunities.com`.
 * The catalog host answers that REST path with 404.
 */
function activeNetRegistrationHost(host: string): string {
  return host === 'ca.apm.activecommunities.com' ? 'anc.ca.apm.activecommunities.com' : host;
}

/**
 * The detail page signup already reads. A catalog page Hale found rewrites to
 * that path on the registration host. Any other URL stays as it is.
 */
export function signupUrlForKnownFind(url: string): string {
  const detail = activeNetDetailRef(url);
  if (detail) {
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return url;
    }
    if (host === detail.host) return url;
    return `https://${detail.host}/${detail.org}/activity/search/detail/${detail.activityId}`;
  }
  const ref = activeNetActivityFromUrl(url);
  if (!ref) return url;
  return `https://${activeNetRegistrationHost(ref.host)}/${ref.org}/activity/search/detail/${ref.activityId}`;
}

export function knownFindFromPage(page: KnownFindPage): KnownFind | null {
  const url = absoluteHttpsUrl(page.url);
  if (!url) return null;
  const title = page.title.trim() || 'class';
  return {
    title,
    url,
    ref: linkRef(url),
    providerItemId: providerItemIdFromUrl(url),
  };
}

/** One row per provider item, else per URL. A detail page wins over a catalog slug. */
export function mergeKnownFinds(pages: readonly KnownFindPage[]): KnownFind[] {
  const byKey = new Map<string, KnownFind>();
  for (const page of pages) {
    const find = knownFindFromPage(page);
    if (!find) continue;
    const key = find.providerItemId ? `item:${find.providerItemId}` : `url:${find.url}`;
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, find);
      continue;
    }
    if (isDetailPage(find.url) && !isDetailPage(prior.url)) byKey.set(key, find);
  }
  return [...byKey.values()];
}

function isDetailPage(url: string): boolean {
  try {
    return /\/activity\/search\/detail\/\d+\/?$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Context for the model: refs and item ids, never the page URL. */
export function knownFindsForModel(
  finds: readonly KnownFind[],
): { title: string; ref: string; providerItemId?: string }[] {
  return finds.map((find) => ({
    title: find.title,
    ref: find.ref,
    ...(find.providerItemId ? { providerItemId: find.providerItemId } : {}),
  }));
}

export function knownFindLinks(finds: readonly KnownFind[]): { title: string; url: string }[] {
  return finds.map((find) => ({ title: find.title, url: find.url }));
}

/**
 * Resolve a find ref or a provider item id to a page Hale already holds.
 * Null when the value is neither, or when the item id matches more than one page.
 */
export function resolveKnownFindPage(
  raw: string,
  links: readonly { url: string }[],
): string | null {
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
  if (FIND_REF.test(unwrapped)) {
    return links.find((link) => linkRef(link.url) === unwrapped)?.url ?? null;
  }
  if (PROVIDER_ITEM.test(unwrapped)) {
    const matches = [
      ...new Set(
        links
          .filter((link) => providerItemIdFromUrl(link.url) === unwrapped)
          .map((link) => link.url),
      ),
    ];
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }
  return null;
}

/**
 * Classes this family was already shown: intake find pages (including a closed
 * session) and activity-history rows that still carry a page.
 */
export async function loadKnownFinds(database: Database, familyId: string): Promise<KnownFind[]> {
  const pages: KnownFindPage[] = [];
  try {
    pages.push(...(await loadFamilyFindPages(database, familyId)));
  } catch (err) {
    if (!isUnreadableIntakeBlob(err)) throw err;
    console.warn(
      { familyId, fault: err instanceof Error ? err.name : 'unknown' },
      'coach: intake find pages unread',
    );
  }
  const history = await database
    .select({
      title: schema.familyActivityHistory.title,
      sourceUrl: schema.familyActivityHistory.sourceUrl,
    })
    .from(schema.familyActivityHistory)
    .where(
      and(
        eq(schema.familyActivityHistory.familyId, familyId),
        isNotNull(schema.familyActivityHistory.sourceUrl),
      ),
    )
    .orderBy(desc(schema.familyActivityHistory.offeredAt))
    .limit(HISTORY_LIMIT);
  for (const row of history) {
    if (row.sourceUrl) pages.push({ title: row.title, url: row.sourceUrl });
  }
  return mergeKnownFinds(pages);
}

/** Keep a find Hale just handed over, so the next coach turn still holds its page. */
export async function rememberKnownFindPages(
  database: Database,
  familyId: string,
  pages: readonly KnownFindPage[],
  now = new Date(),
): Promise<void> {
  const incoming = mergeKnownFinds(pages);
  if (incoming.length === 0) return;
  const held = await loadKnownFinds(database, familyId);
  const heldUrls = new Set(held.map((find) => find.url));
  const heldItems = new Set(
    held.flatMap((find) => (find.providerItemId ? [find.providerItemId] : [])),
  );
  const fresh = incoming.filter((find) => {
    if (heldUrls.has(find.url)) return false;
    if (find.providerItemId && heldItems.has(find.providerItemId)) return false;
    return true;
  });
  if (fresh.length === 0) return;
  const picks: ActivityPick[] = fresh.map((find) => ({
    name: find.title,
    ageFit: '',
    when: null,
    price: null,
    sourceName: 'web',
    source: 'web',
    url: find.url,
  }));
  await recordActivityOffers(database, familyId, picks, now);
}
