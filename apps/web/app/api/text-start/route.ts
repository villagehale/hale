import { isEnabled } from '@hale/flags';
import { db } from '~/lib/db';
import { clientIp, enforceRateLimit } from '~/lib/rate-limit/apply';
import {
  type TextStartRequestDeps,
  handleTextStartRequest,
  textStartCorsHeaders,
} from '~/lib/text-start/handler';
import { textStartRateKey } from '~/lib/text-start/store';

/**
 * VIL-918 · mint a text-start token. The marketing site calls this from its
 * own server, or from the browser on villagehale.com. The contract — body
 * shape, the locked prefills, and `{ enabled: false }` while the text-start
 * door is off —
 * is `handleTextStartRequest`.
 *
 * The IP cap is a flood guard. A site server sending for many visitors shares
 * one address, so it is wide, and it fails closed. The per-distinct-id cap is
 * the one that bounds a single browser. The id is hashed before it is used as
 * a limiter key. A 429, or any other non-2xx, means open the composer with no
 * token. The tap still has to work.
 */

export const runtime = 'nodejs';

function withCors(req: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  textStartCorsHeaders(req.headers.get('origin')).forEach((value, key) => {
    headers.set(key, value);
  });
  return new Response(response.body, { status: response.status, headers });
}

export function OPTIONS(req: Request): Response {
  return new Response(null, {
    status: 204,
    headers: textStartCorsHeaders(req.headers.get('origin')),
  });
}

export async function POST(req: Request): Promise<Response> {
  const limited = await enforceRateLimit('text-start', clientIp(req), true);
  if (limited) return withCors(req, limited);

  const enabled = isEnabled('text-start-door');
  const deps: TextStartRequestDeps = {
    database: enabled ? db() : unusedDatabase(),
    now: new Date(),
    enabled,
    limitDistinctId: (distinctId) =>
      enforceRateLimit('text-start-id', textStartRateKey(distinctId), true),
  };
  return withCors(req, await handleTextStartRequest(req, deps));
}

/** A dark flag must not open a database connection to answer `{ enabled: false }`. */
function unusedDatabase(): TextStartRequestDeps['database'] {
  return new Proxy({} as TextStartRequestDeps['database'], {
    get() {
      throw new Error('text-start: database used while the text-start door is off');
    },
  });
}
