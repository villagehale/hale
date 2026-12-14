import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { InboundMediaPart } from '~/lib/channel/inbound-media';
import type { InboundRouteDeps } from '~/lib/channel/inbound-route';
import { sourceCodeFromBody } from '~/lib/channel/intake/copy';
import { isJoinCode } from '~/lib/channel/join/code';
import { loadOpenJoinInvite } from '~/lib/channel/join/invites';
import { enqueuePersistedLinqInbound } from '~/lib/channel/linq/acknowledge';
import type { LinqIntakeEnqueue } from '~/lib/channel/linq/intake-job';
import { LINQ_WEBHOOK_VERSION } from '~/lib/channel/linq/signature';
import { fakeSender, readMedia } from '~/lib/channel/preview-fake-inbound';
import {
  type ProbeHouseholdDecision,
  familyIdsForPhone,
  probeHouseholdDecision,
  prodProbeFamilyIds,
} from '~/lib/channel/probe-household';
import { prodProbeDoorEnabled, readProdProbeCaptured } from '~/lib/channel/prod-probe-capture';
import { hasLinkShape } from '~/lib/format/link-shape';

/**
 * Production probe door.
 *
 * A scripted acceptance run POSTs a fictional +1 437-555 number. The text is
 * stored as the same `linq_inbound_events` row a Linq webhook writes, and the
 * turn runs later on that drain. This door does not run the turn itself.
 * Replies are captured and never handed to a provider. The door is a 404 unless
 * `PROD_PROBE_DOOR_ENABLED` is exactly `true`. The secret is compared by digest
 * so a short header cannot throw and the two lengths never leak.
 *
 * A family is accepted only when it is listed in `PROD_PROBE_FAMILIES` and
 * every phone on it is fictional. A listed family that has a real phone is
 * refused. A fictional number that is not on a family yet may still enter.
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

async function refuseHousehold(
  database: InboundRouteDeps['database'],
  familyId: string,
  env: Env,
): Promise<ProbeHouseholdDecision | null> {
  const decision = await probeHouseholdDecision(database, familyId, env);
  if (decision !== 'allow') return decision;
  // Listing is a hard limit on the door. An all-fictional family that is not
  // named here is not accepted, even though a chat send to it stays held.
  if (!prodProbeFamilyIds(env).has(familyId.trim().toLowerCase())) return 'not_probe';
  return null;
}

/**
 * The same webhook a Linq `message.received` is. The chat id is the fictional
 * number, so a later chat send, mark-read, or typing bubble is held and never
 * fetched. Two texts from one number share that chat, which is what the burst
 * fold matches on.
 */
function probeLinqBody(input: {
  from: string;
  text: string;
  messageId: string;
  eventId: string;
  sentAt: Date;
  media: InboundMediaPart[] | null;
}): string {
  const parts: Record<string, unknown>[] = [];
  if (input.text.trim()) parts.push({ type: 'text', value: input.text });
  for (const part of input.media ?? []) {
    parts.push({ type: 'media', url: part.url, mime_type: part.mime });
  }
  return JSON.stringify({
    api_version: 'v3',
    webhook_version: LINQ_WEBHOOK_VERSION,
    event_type: 'message.received',
    event_id: input.eventId,
    created_at: input.sentAt.toISOString(),
    data: {
      chat: { id: input.from, is_group: false },
      id: input.messageId,
      direction: 'inbound',
      sender_handle: { handle: input.from, is_me: false },
      parts,
      sent_at: input.sentAt.toISOString(),
      service: 'iMessage',
    },
  });
}

/**
 * POST { from, text, media? | attachments?, links? }. Stores the Linq event
 * and enqueues the drain. The turn is not run here. Links are accepted only
 * when `hasLinkShape` says they are links, and they are appended so the
 * normal path sees them.
 */
export async function handleProdProbeInbound(
  req: Request,
  deps: InboundRouteDeps &
    Gate & {
      enqueueIntake: (job: LinqIntakeEnqueue) => Promise<void>;
    },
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
  const eventId = `prod-probe-event-${randomUUID()}`;
  const rawBody = probeLinqBody({
    from,
    text: body,
    messageId: providerId,
    eventId,
    sentAt: now,
    media,
  });
  const queued = await enqueuePersistedLinqInbound(
    { ...deps, enqueueIntake: deps.enqueueIntake },
    rawBody,
    now,
  );
  if (queued.status !== 200) {
    log.info({ route: 'probe_inbound', from, status: queued.status }, 'prod probe');
    return queued;
  }
  log.info({ route: 'probe_inbound', from, outcome: 'queued', providerId }, 'prod probe');
  const ack = (await queued.json()) as Record<string, unknown>;
  return json({ ...ack, providerId });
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
