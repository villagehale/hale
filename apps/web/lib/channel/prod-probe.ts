import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { countedInbound, inboundOutcomeName } from '~/lib/channel/inbound-outcome';
import type { InboundRouteDeps } from '~/lib/channel/inbound-route';
import { sourceCodeFromBody } from '~/lib/channel/intake/copy';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { isJoinCode } from '~/lib/channel/join/code';
import { loadOpenJoinInvite } from '~/lib/channel/join/invites';
import { deliverFakeInboundTurn, fakeSender, readMedia } from '~/lib/channel/preview-fake-inbound';
import {
  type ProbeHouseholdDecision,
  familyIdsForPhone,
  probeHouseholdDecision,
} from '~/lib/channel/probe-household';
import {
  ProdProbeCaptureRefused,
  captureProdProbeImage,
  captureProdProbePhone,
  prodProbeDoorEnabled,
  readProdProbeCaptured,
} from '~/lib/channel/prod-probe-capture';
import { isSyntheticProbeNumber, normalizePhoneE164 } from '~/lib/channels/phone';
import { hasLinkShape } from '~/lib/format/link-shape';

/**
 * Production probe door.
 *
 * A scripted acceptance run POSTs a fictional +1 437-555 number. The text runs
 * the same `routeInboundText` the Linq door runs (intake, burst, coach handoff).
 * Replies are captured and never handed to a provider. The door is a 404 unless
 * `PROD_PROBE_DOOR_ENABLED` is exactly `true`. The secret is compared by digest
 * so a short header cannot throw and the two lengths never leak.
 *
 * The household must be all fictional numbers, or listed in `PROD_PROBE_FAMILIES`
 * with no real number. A listed family that has a real phone is refused.
 */

type Env = Readonly<Record<string, string | undefined>>;

interface Gate {
  env?: Env;
}

const MAX_LINKS = 8;
const LINK_MAX = 2_048;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function secretMatches(req: Request, env: Env): boolean {
  const secret = (env.PROD_PROBE_SECRET ?? '').trim();
  const given = (req.headers.get('PROD_PROBE_SECRET') ?? '').trim();
  if (!secret || !given) return false;
  return timingSafeEqual(digest(secret), digest(given));
}

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

function plainNotFound(): Response {
  return new Response(null, { status: 404 });
}

function probeLog(deps: { log?: Pick<Console, 'info' | 'error'> }): Pick<
  Console,
  'info' | 'error'
> {
  return deps.log ?? console;
}

/**
 * 404 while the door is dark, before the body is read, so the path is not
 * advertised. 401 when it is on and the secret is missing or wrong. No log
 * line while the door is dark.
 */
export function prodProbeRouteGate(
  req: Request,
  env: Env,
  log: Pick<Console, 'info' | 'error'>,
  route: 'probe_inbound' | 'probe_captured',
): Response | null {
  if (!prodProbeDoorEnabled(env)) return plainNotFound();
  if (!secretMatches(req, env)) {
    log.info({ route, status: 401 }, 'prod probe');
    return json({ error: 'unauthorized' }, 401);
  }
  return null;
}

function readLinks(raw: unknown): string[] | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_LINKS) return 'invalid';
  const links: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > LINK_MAX || !hasLinkShape(item)) {
      return 'invalid';
    }
    links.push(item);
  }
  return links;
}

function appendLinks(text: string, links: string[] | null): string {
  if (!links || links.length === 0) return text;
  const extra = links.filter((link) => !text.includes(link));
  return [text.trim(), ...extra].filter((part) => part.length > 0).join('\n');
}

/** The turn's transport captures fictional recipients and refuses every other one. */
function probeOnlyTransport(inner: ChannelTransport): ChannelTransport {
  return {
    ...inner,
    async send(input) {
      const to = normalizePhoneE164(input.to);
      if (!to || !isSyntheticProbeNumber(to)) {
        throw new ProdProbeCaptureRefused('recipient_not_synthetic');
      }
      return captureProdProbePhone({ ...input, to });
    },
    ...(inner.sendImage
      ? {
          async sendImage(input) {
            const to = normalizePhoneE164(input.to);
            if (!to || !isSyntheticProbeNumber(to)) {
              throw new ProdProbeCaptureRefused('recipient_not_synthetic');
            }
            return captureProdProbeImage({ ...input, to });
          },
        }
      : {}),
  };
}

function withProbeCapture(deps: InboundRouteDeps): InboundRouteDeps {
  return {
    ...deps,
    intake: (transport, linq) => {
      const built = deps.intake(transport, linq);
      return { ...built, transport: probeOnlyTransport(built.transport) };
    },
  };
}

async function refuseHousehold(
  database: InboundRouteDeps['database'],
  familyId: string,
  env: Env,
): Promise<ProbeHouseholdDecision | null> {
  const decision = await probeHouseholdDecision(database, familyId, env);
  return decision === 'allow' ? null : decision;
}

/**
 * POST { from, text, media? | attachments?, links? }. SMS only: an iMessage
 * chat would answer through the partner API. Links are accepted only when
 * `hasLinkShape` says they are links, and they are appended so the normal
 * path sees them.
 */
export async function handleProdProbeInbound(
  req: Request,
  deps: InboundRouteDeps & Gate,
): Promise<Response> {
  const env = deps.env ?? process.env;
  const log = probeLog(deps);
  const shut = prodProbeRouteGate(req, env, log, 'probe_inbound');
  if (shut) return shut;

  let payload: {
    from?: unknown;
    text?: unknown;
    media?: unknown;
    attachments?: unknown;
    links?: unknown;
  };
  try {
    payload = (await req.json()) as typeof payload;
  } catch {
    log.info({ route: 'probe_inbound', status: 400, reason: 'malformed' }, 'prod probe');
    return json({ error: 'malformed' }, 400);
  }
  const from = fakeSender(payload.from);
  if (!from) {
    log.info({ route: 'probe_inbound', status: 400, reason: 'sender_not_fictional' }, 'prod probe');
    return json({ error: 'sender_not_fictional' }, 400);
  }
  const text = typeof payload.text === 'string' ? payload.text : '';
  const links = readLinks(payload.links);
  if (links === 'invalid') {
    log.info({ route: 'probe_inbound', from, status: 400, reason: 'links_invalid' }, 'prod probe');
    return json({ error: 'links_invalid' }, 400);
  }
  const body = appendLinks(text, links);
  const rawMedia = payload.attachments !== undefined ? payload.attachments : payload.media;
  const media = readMedia(rawMedia);
  if (media === 'invalid') {
    log.info({ route: 'probe_inbound', from, status: 400, reason: 'media_invalid' }, 'prod probe');
    return json({ error: 'media_invalid' }, 400);
  }
  if (!body.trim() && !media) {
    log.info({ route: 'probe_inbound', from, status: 400, reason: 'empty' }, 'prod probe');
    return json({ error: 'empty' }, 400);
  }

  const now = deps.now?.() ?? new Date();
  const code = sourceCodeFromBody(body);
  if (code && isJoinCode(code)) {
    const invite = await loadOpenJoinInvite(deps.database, code, now);
    if (invite) {
      const refused = await refuseHousehold(deps.database, invite.familyId, env);
      if (refused) {
        const reason = refused === 'real_number' ? 'family_has_real_number' : 'family_not_probe';
        log.info({ route: 'probe_inbound', from, status: 400, reason }, 'prod probe');
        return json({ error: reason }, 400);
      }
    }
  }
  for (const familyId of await familyIdsForPhone(deps.database, from)) {
    const refused = await refuseHousehold(deps.database, familyId, env);
    if (refused) {
      const reason = refused === 'real_number' ? 'family_has_real_number' : 'family_not_probe';
      log.info({ route: 'probe_inbound', from, status: 400, reason }, 'prod probe');
      return json({ error: reason }, 400);
    }
  }

  const providerId = `prod-probe-inbound-${randomUUID()}`;
  try {
    const routed = await deliverFakeInboundTurn(withProbeCapture(deps), {
      from,
      text: body,
      media,
      imessageChatId: null,
      providerId,
    });
    const outcome = inboundOutcomeName(routed.outcome);
    log.info({ route: 'probe_inbound', from, outcome, providerId }, 'prod probe');
    await deps.countOutcome(...countedInbound(routed.outcome));
    return json({ outcome, providerId });
  } catch (err) {
    log.error(
      { route: 'probe_inbound', from, err: err instanceof Error ? err.name : 'error' },
      'prod probe',
    );
    throw err;
  }
}

/** GET ?to=+1437555XXXX — captured bubbles for that fictional number, oldest first. */
export async function handleProdProbeCapturedRead(
  req: Request,
  deps: Pick<InboundRouteDeps, 'database'> & Partial<Pick<InboundRouteDeps, 'log'>> & Gate,
): Promise<Response> {
  const env = deps.env ?? process.env;
  const log = probeLog(deps);
  const shut = prodProbeRouteGate(req, env, log, 'probe_captured');
  if (shut) return shut;
  const to = fakeSender(new URL(req.url).searchParams.get('to'));
  if (!to) {
    log.info(
      { route: 'probe_captured', status: 400, reason: 'sender_not_fictional' },
      'prod probe',
    );
    return json({ error: 'sender_not_fictional' }, 400);
  }
  const rows = await readProdProbeCaptured(deps.database, to);
  const sends = rows.map((row) => ({
    body: row.body,
    mediaUrls: row.mediaUrls,
    decorations: row.decorations,
    providerMessageId: row.providerMessageId,
    capturedAt:
      row.capturedAt instanceof Date
        ? row.capturedAt.toISOString()
        : new Date(row.capturedAt).toISOString(),
  }));
  log.info({ route: 'probe_captured', to, count: sends.length }, 'prod probe');
  return json({ to, count: sends.length, sends });
}
