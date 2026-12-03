import { posthogHost } from '@hale/flags';

/**
 * The Errors section of the daily #ops post (VIL-907).
 *
 * PostHog already alerts #ops when an issue is new, but the daily post had no
 * error section, and a title like `AgentError_coach: redacted` does not say what
 * broke. This reads `$exception` for the last 8 days through the personal API key
 * flag sync already uses (`POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`) and
 * keeps new issues plus anything that spiked against the previous 7 days.
 *
 * The query interpolates nothing but timestamps this module formatted. Links are
 * built here. A URL from the response is never forwarded. A missing key is
 * `not_configured`; a failed read is `unavailable`. The daily post still goes out.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 8;
const SHOWN = 8;
const DEFAULT_PROJECT_ID = '486181';
const QUERY_TIMEOUT_MS = 8_000;
/** A spike: at least 3 in the day, and at least 3× the prior week's daily rate. */
const SPIKE_MIN = 3;

const ISSUE_NAME = /^[A-Za-z0-9_./:-]{1,120}$/;
const LANE = /^[a-z][a-z0-9_]{0,39}$/;
const ISSUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_ID = /^\d{1,12}$/;
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

export interface OpsErrorIssue {
  kind: 'new' | 'spike';
  name: string;
  /** Exceptions in the last 24h. */
  count: number;
  /** Exceptions in the 7 days before that. */
  baseline: number;
  lane: string;
  parents: 'hit' | 'clear';
  href: string;
}

export type OpsErrorReport =
  | { status: 'ok'; issues: OpsErrorIssue[] }
  | { status: 'unavailable' }
  | { status: 'not_configured' };

const COLUMNS = ['fp', 'lane', 'parents_hit', 'day_count', 'prior_count', 'issue_id'] as const;

type Reader = (end: Date) => Promise<OpsErrorReport>;

let readerOverride: Reader | null = null;

/** Test seam. The daily aggregate uses this instead of the network. */
export function setOpsErrorReaderForTests(reader: Reader | null): void {
  readerOverride = reader;
}

export function resetOpsErrorReaderForTests(): void {
  readerOverride = null;
}

function httpsOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function apiOrigin(env: Record<string, string | undefined>): string | null {
  const configured = env.POSTHOG_API_HOST?.replace(/\/$/, '');
  const raw = configured || posthogHost(env).replace('.i.posthog.com', '.posthog.com');
  return httpsOrigin(raw);
}

function projectId(env: Record<string, string | undefined>): string {
  const id = env.POSTHOG_PROJECT_ID?.trim();
  return id && PROJECT_ID.test(id) ? id : DEFAULT_PROJECT_ID;
}

function hogStamp(date: Date): string {
  const stamp = date.toISOString().slice(0, 19).replace('T', ' ');
  if (!STAMP.test(stamp)) throw new Error('ops errors: bad timestamp');
  return stamp;
}

function query(priorStart: string, dayStart: string, end: string): string {
  return `
SELECT
  fp,
  any(lane) AS lane,
  countIf(parents = 'hit') AS parents_hit,
  countIf(timestamp >= toDateTime('${dayStart}')) AS day_count,
  countIf(timestamp < toDateTime('${dayStart}')) AS prior_count,
  any(issue_id) AS issue_id
FROM (
  SELECT
    if(
      notEmpty(toString(properties['$exception_fingerprint'])),
      toString(properties['$exception_fingerprint']),
      toString(properties['$exception_types'])
    ) AS fp,
    toString(properties['lane']) AS lane,
    toString(properties['parents']) AS parents,
    toString(properties['$exception_issue_id']) AS issue_id,
    timestamp
  FROM events
  WHERE event = '$exception'
    AND timestamp >= toDateTime('${priorStart}')
    AND timestamp < toDateTime('${end}')
)
GROUP BY fp
HAVING day_count > 0
ORDER BY day_count DESC
LIMIT 200`.trim();
}

function asRows(body: unknown): { columns: string[] | null; rows: unknown[][] } {
  if (!body || typeof body !== 'object') return { columns: null, rows: [] };
  const record = body as { columns?: unknown; results?: unknown };
  const columns = Array.isArray(record.columns)
    ? record.columns.filter((column): column is string => typeof column === 'string')
    : null;
  if (!Array.isArray(record.results)) return { columns, rows: [] };
  const rows = record.results.flatMap((row) => {
    if (Array.isArray(row)) return [row];
    if (!row || typeof row !== 'object') return [];
    const object = row as Record<string, unknown>;
    return [COLUMNS.map((column) => object[column])];
  });
  return { columns, rows };
}

function columnAt(
  columns: string[] | null,
  name: (typeof COLUMNS)[number],
  fallback: number,
): number {
  if (!columns) return fallback;
  const at = columns.indexOf(name);
  return at >= 0 ? at : fallback;
}

function countOf(value: unknown): number | null {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 999_999) return null;
  return Math.floor(parsed);
}

function issueHref(origin: string, id: string, issueId: string): string {
  const index = `${origin}/project/${id}/error_tracking`;
  return ISSUE_ID.test(issueId) ? `${index}/${issueId}` : index;
}

function classify(day: number, prior: number): 'new' | 'spike' | null {
  if (prior === 0 && day > 0) return 'new';
  if (day >= SPIKE_MIN && day * 7 >= prior * SPIKE_MIN) return 'spike';
  return null;
}

function issuesFrom(body: unknown, origin: string, id: string): OpsErrorIssue[] {
  const { columns, rows } = asRows(body);
  const at = (name: (typeof COLUMNS)[number], fallback: number) =>
    columnAt(columns, name, fallback);
  const issues: OpsErrorIssue[] = [];
  for (const row of rows) {
    const day = countOf(row[at('day_count', 3)]);
    const prior = countOf(row[at('prior_count', 4)]);
    if (day === null || prior === null) continue;
    const kind = classify(day, prior);
    if (!kind) continue;
    const rawName = row[at('fp', 0)];
    const rawLane = row[at('lane', 1)];
    const parents = countOf(row[at('parents_hit', 2)]) ?? 0;
    const rawIssue = row[at('issue_id', 5)];
    const name =
      typeof rawName === 'string' && ISSUE_NAME.test(rawName) && !/\d{7,}/.test(rawName)
        ? rawName
        : 'unclassified';
    if (name === 'unclassified' && (typeof rawName !== 'string' || rawName.trim() === '')) continue;
    issues.push({
      kind,
      name,
      count: day,
      baseline: prior,
      lane: typeof rawLane === 'string' && LANE.test(rawLane) ? rawLane : 'unknown',
      parents: parents > 0 ? 'hit' : 'clear',
      href: issueHref(origin, id, typeof rawIssue === 'string' ? rawIssue : ''),
    });
  }
  issues.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'new' ? -1 : 1;
    return b.count - a.count || a.name.localeCompare(b.name);
  });
  return issues;
}

/** The network read. Tests call this with a stubbed `fetch`. */
export async function readOpsErrorsFromPosthog(
  end: Date,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<OpsErrorReport> {
  const key = env.POSTHOG_PERSONAL_API_KEY?.trim();
  const origin = apiOrigin(env);
  if (!key || !origin) return { status: 'not_configured' };
  const id = projectId(env);
  const dayStart = hogStamp(new Date(end.getTime() - DAY_MS));
  const priorStart = hogStamp(new Date(end.getTime() - WINDOW_DAYS * DAY_MS));
  const until = hogStamp(end);
  let response: Response;
  try {
    response = await fetchImpl(`${origin}/api/projects/${id}/query/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: { kind: 'HogQLQuery', query: query(priorStart, dayStart, until) },
      }),
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
  } catch (err) {
    console.error('ops daily: posthog error query failed', {
      err: err instanceof Error ? err.name : 'unknown',
    });
    return { status: 'unavailable' };
  }
  if (!response.ok) {
    console.error('ops daily: posthog error query failed', { status: response.status });
    return { status: 'unavailable' };
  }
  try {
    return { status: 'ok', issues: issuesFrom(await response.json(), origin, id) };
  } catch (err) {
    console.error('ops daily: posthog error query failed', {
      err: err instanceof Error ? err.name : 'unknown',
    });
    return { status: 'unavailable' };
  }
}

export async function readOpsErrors(end: Date): Promise<OpsErrorReport> {
  if (readerOverride) return readerOverride(end);
  if (process.env.VITEST) return { status: 'not_configured' };
  return readOpsErrorsFromPosthog(end);
}

const FALLBACK_HOST = 'us.posthog.com';

/** A PostHog error-tracking URL this module built. Anything else is replaced. */
function allowedHref(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return false;
  }
  if (!/^[a-z0-9.-]+$/i.test(url.hostname)) return false;
  const parts = url.pathname.split('/').filter((part) => part.length > 0);
  if (parts.length < 3 || parts.length > 4) return false;
  if (parts[0] !== 'project' || parts[2] !== 'error_tracking') return false;
  if (!PROJECT_ID.test(parts[1] ?? '')) return false;
  return parts.length === 3 || ISSUE_ID.test(parts[3] ?? '');
}

function fallbackHref(): string {
  return ['https:', `//${FALLBACK_HOST}/project/${DEFAULT_PROJECT_ID}/error_tracking`].join('');
}

function issueLine(issue: OpsErrorIssue): string {
  const name =
    ISSUE_NAME.test(issue.name) && !/\d{7,}/.test(issue.name) ? issue.name : 'unclassified';
  const lane = LANE.test(issue.lane) ? issue.lane : 'unknown';
  const parents = issue.parents === 'hit' ? 'parents hit' : 'parents clear';
  const href = allowedHref(issue.href) ? issue.href : fallbackHref();
  const count =
    issue.kind === 'spike'
      ? `x${countOf(issue.count) ?? 0} vs ${countOf(issue.baseline) ?? 0}/7d`
      : `x${countOf(issue.count) ?? 0}`;
  return `${issue.kind} ${name} ${count} lane ${lane} ${parents} ${href}`;
}

/** One block. Counts, a lane, whether parents were hit, and a PostHog link. */
export function composeOpsErrorsSection(report: OpsErrorReport): string {
  if (report.status === 'unavailable') return 'Errors: unavailable';
  if (report.status === 'not_configured') return 'Errors: not_configured';
  if (report.issues.length === 0) return 'Errors (24h): none';
  const fresh = report.issues.filter((issue) => issue.kind === 'new').length;
  const spiked = report.issues.filter((issue) => issue.kind === 'spike').length;
  const shown = report.issues.slice(0, SHOWN).map(issueLine);
  const extra = report.issues.length - shown.length;
  return [
    `Errors (24h): ${fresh} new, ${spiked} spiked`,
    ...shown,
    ...(extra > 0 ? [`+${extra} more`] : []),
  ].join('\n');
}
