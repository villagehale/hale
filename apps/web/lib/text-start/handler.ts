import type { Database } from '@hale/db';
import { analyticsDistinctId } from '@hale/types';
import {
  TEXT_START_PREFILL_EN,
  buildTextStartBody,
  isTextStartPrefill,
  isTextStartSource,
} from './grammar';
import { insertTextStartToken } from './store';

/**
 * POST /api/text-start — the mint the marketing site calls. apps/site cannot
 * import the database, so the click asks this server for the composer body.
 *
 *   POST { distinctId?: string, source?: string | null, prefill?: string }
 *
 * `prefill` omitted is the locked English sentence. Any other sentence than
 * the locked English or French hello is 400. An odd `source` is dropped, not
 * rejected. The response `body` is the full composer text. The site puts that
 * string into its existing sms builder and does not assemble the tag itself.
 *
 * While the text-start door is off the answer is `{ enabled: false }` and nothing is
 * written. A missing distinct id, or a mint that could not be stored, still
 * returns a body so the click can open the composer.
 */

const MAX_BODY_BYTES = 2_000;

export const TEXT_START_ORIGINS = [
  'https://www.villagehale.com',
  'https://villagehale.com',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
] as const;

export interface TextStartRequestDeps {
  database: Database;
  now: Date;
  enabled: boolean;
  limitDistinctId?: (distinctId: string) => Promise<Response | null>;
}

export function textStartCorsHeaders(origin: string | null): Headers {
  const headers = new Headers();
  if (origin && (TEXT_START_ORIGINS as readonly string[]).includes(origin)) {
    headers.set('access-control-allow-origin', origin);
    headers.set('vary', 'Origin');
    headers.set('access-control-allow-methods', 'POST, OPTIONS');
    headers.set('access-control-allow-headers', 'content-type');
    headers.set('access-control-max-age', '600');
  }
  return headers;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

export async function handleTextStartRequest(
  req: Request,
  deps: TextStartRequestDeps,
): Promise<Response> {
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: 'too_large' }, 413);
  if (!deps.enabled) return json({ enabled: false });

  let payload: Record<string, unknown>;
  try {
    const parsed = raw.length === 0 ? {} : (JSON.parse(raw) as unknown);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json({ error: 'malformed' }, 400);
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'malformed' }, 400);
  }

  const prefill =
    payload.prefill === undefined || payload.prefill === null
      ? TEXT_START_PREFILL_EN
      : payload.prefill;
  if (typeof prefill !== 'string' || !isTextStartPrefill(prefill)) {
    return json({ error: 'prefill' }, 400);
  }

  const source =
    typeof payload.source === 'string' && isTextStartSource(payload.source) ? payload.source : null;
  const distinctId = analyticsDistinctId(payload.distinctId);
  if (!distinctId) {
    return json({
      enabled: true,
      token: null,
      reason: 'no_distinct_id',
      body: buildTextStartBody(prefill, source, null),
    });
  }

  const limited = deps.limitDistinctId ? await deps.limitDistinctId(distinctId) : null;
  if (limited) return limited;

  const minted = await insertTextStartToken(deps.database, {
    distinctId,
    sourceCode: source,
    now: deps.now,
  });
  if (!minted) {
    return json({
      enabled: true,
      token: null,
      reason: 'unavailable',
      body: buildTextStartBody(prefill, source, null),
    });
  }

  return json({
    enabled: true,
    token: minted.token,
    body: buildTextStartBody(prefill, source, minted.token),
    expiresAt: minted.expiresAt.toISOString(),
  });
}
