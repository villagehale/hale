import { acceptCatalogKeywords } from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery, namesAPerson } from '~/lib/channel/activity/deidentify';
import type { FindAck } from '~/lib/channel/activity/grounded-find';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { dayKeyIn } from '~/lib/plan/spine';

/**
 * One live search when a parent names an activity during the cold-start walk.
 *
 * The search and a short acknowledgement start together. The acknowledgement
 * has no search. If the listing is back before {@link NAMED_FIND_ACK_MS}, the
 * acknowledgement is not sent. If it is not, the acknowledgement goes out,
 * then a still-looking line, and the listing is sent when the same search
 * lands. That wait is only when the first bubble goes out. The search itself
 * keeps {@link NAMED_FIND_BUDGET_MS}, and it is not cancelled.
 *
 * The child's name stays off the query. A finder that is absent is logged and
 * named `not_configured`.
 */
export const NAMED_FIND_BUDGET_MS = 8_000;

/** When the first bubble goes out if the listing is still running. The search is not stopped. */
export const NAMED_FIND_ACK_MS = 4_500;

export interface NamedFindResult {
  status: 'picks' | 'empty' | 'pending' | 'unavailable' | 'not_configured' | 'refused';
  lines: string[];
  urls: string[];
  /** The grounded reply, when it passed the listing guards. */
  reply: string | null;
  /** Sent when the search did not come back and the acknowledgement did. */
  missed: string | null;
  /** True once the acknowledgement and the still-looking line were sent. */
  sentSlow: boolean;
  /** De-identified subject, for the follow-up row. Null when there is nothing safe to store. */
  subject: string | null;
  search: { ran: boolean; empty: boolean; unavailable?: boolean } | null;
  pending: boolean;
}

/**
 * Fields, not a sentence. The model writes the reply in the parent's language
 * and does not copy an English label out of the line.
 */
export function namedFindLine(pick: ActivityPick): string {
  const age = pick.ageFit.trim();
  return JSON.stringify({
    name: pick.name,
    ...(age ? { ageFit: age } : {}),
    ...(pick.when ? { when: pick.when } : {}),
    ...(pick.price ? { price: pick.price } : {}),
    ...(pick.place ? { place: pick.place } : {}),
    ...(typeof pick.openings === 'number' ? { openings: pick.openings } : {}),
    ...(pick.alternative ? { alternative: pick.alternative } : {}),
  });
}

function fromPicks(
  picks: readonly ActivityPick[],
  subject: string | null,
  reply: string | null,
  sentSlow: boolean,
): NamedFindResult {
  const lines = picks.map(namedFindLine);
  const urls = picks.flatMap((pick) => {
    const url = absoluteHttpsUrl(pick.url);
    return url ? [url] : [];
  });
  if (lines.length === 0) {
    return {
      status: 'empty',
      lines: [],
      urls: [],
      reply: null,
      missed: null,
      sentSlow,
      subject,
      search: { ran: true, empty: true },
      pending: false,
    };
  }
  return {
    status: 'picks',
    lines,
    urls,
    reply,
    missed: null,
    sentSlow,
    subject,
    search: { ran: true, empty: false },
    pending: false,
  };
}

function blank(
  status: NamedFindResult['status'],
  extra: Partial<NamedFindResult> = {},
): NamedFindResult {
  return {
    status,
    lines: [],
    urls: [],
    reply: null,
    missed: null,
    sentSlow: false,
    subject: null,
    search: null,
    pending: false,
    ...extra,
  };
}

export async function runNamedFind(input: {
  finder: ActivityFinder | null;
  town: string | null;
  keyword: string | null;
  keywords?: readonly string[] | null;
  window: 'weekend' | null;
  ageMonths: readonly number[];
  now: Date;
  timeZone: string | null;
  householdNames: readonly string[];
  language?: string | null;
  /** Test seam for the first bubble. Production uses {@link NAMED_FIND_ACK_MS}. */
  budgetMs?: number;
  /** Acknowledgement writer. Absent, a slow search waits without a first bubble. */
  ack?: () => Promise<FindAck | null>;
  /** Sends one model-written line before the listing, when the search is still out. */
  onSlow?: (text: string) => Promise<void>;
}): Promise<NamedFindResult> {
  const keywords = acceptCatalogKeywords([
    ...(input.keyword ? [input.keyword] : []),
    ...(input.keywords ?? []),
  ]).filter((word) => !namesAPerson(word, input.householdNames));
  const subjectSeed = keywords[0] ?? (input.window === 'weekend' ? 'weekend activities' : '');
  const finder = input.finder;
  if (!finder) {
    console.info({ outcome: 'not_configured' }, 'cold-start find: skipped: not_configured');
    return blank('not_configured', {
      search: { ran: false, empty: false, unavailable: true },
    });
  }
  const today = input.timeZone ? dayKeyIn(input.now, input.timeZone) : null;
  const query = deidentifyActivityQuery({
    subject: subjectSeed,
    town: input.town,
    stage: null,
    householdNames: input.householdNames,
    today,
  });
  if (!query.ok) {
    console.info({ outcome: 'refused', reason: query.refusal }, 'cold-start find: query refused');
    return blank('refused', {
      search: { ran: false, empty: false, unavailable: true },
    });
  }
  const options = {
    ageMonths: input.ageMonths,
    budgetMs: NAMED_FIND_BUDGET_MS,
    reads: 'parallel' as const,
    ...(input.language ? { language: input.language } : {}),
  };
  const search = finder.find(query.query, options).then(
    (found) => ({ kind: 'done' as const, found }),
    (err: unknown) => ({ kind: 'error' as const, err }),
  );
  const ack = (input.ack ? input.ack() : Promise.resolve(null)).then(
    (value) => value,
    () => null,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<'budget'>((resolve) => {
    timer = setTimeout(() => resolve('budget'), input.budgetMs ?? NAMED_FIND_ACK_MS);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  });
  const raced = await Promise.race([
    search.then((value) => ({ kind: 'search' as const, value })),
    budget.then((value) => ({ kind: value })),
  ]);
  if (timer) clearTimeout(timer);

  if (raced.kind === 'search') return finish(raced.value, query.query.subject, false, null);

  let sentSlow = false;
  const spoken = await ack;
  if (spoken && input.onSlow) {
    try {
      await input.onSlow(spoken.line);
      await input.onSlow(spoken.later);
      sentSlow = true;
    } catch (err) {
      console.error(
        { err: err instanceof Error ? err.name : 'unknown' },
        'cold-start find: acknowledgement not sent',
      );
    }
  }
  const settled = await search;
  return finish(settled, query.query.subject, sentSlow, spoken?.missed ?? null);
}

function finish(
  raced:
    | { kind: 'done'; found: Awaited<ReturnType<ActivityFinder['find']>> }
    | { kind: 'error'; err: unknown },
  subject: string,
  sentSlow: boolean,
  missed: string | null,
): NamedFindResult {
  if (raced.kind === 'error') {
    console.error(
      { err: raced.err instanceof Error ? raced.err.name : 'unknown' },
      'cold-start find: search failed',
    );
    return blank('unavailable', { subject, sentSlow, missed, pending: !sentSlow });
  }
  const found = raced.found;
  const replyField = (found as { reply?: unknown }).reply;
  const reply = typeof replyField === 'string' ? replyField : null;
  if (!found.found) {
    if (found.reason === 'no_picks') return fromPicks([], subject, null, sentSlow);
    console.info({ outcome: found.reason }, 'cold-start find: no listing');
    return blank(found.reason === 'client_unavailable' ? 'not_configured' : 'unavailable', {
      subject,
      sentSlow,
      missed,
      pending: found.reason !== 'client_unavailable' && !sentSlow,
      search:
        found.reason === 'client_unavailable'
          ? { ran: false, empty: false, unavailable: true }
          : null,
    });
  }
  return fromPicks(found.picks, subject, reply, sentSlow);
}
