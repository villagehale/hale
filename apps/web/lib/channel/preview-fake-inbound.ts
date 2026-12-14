import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { type InboundMediaPart, classifyInboundMedia } from '~/lib/channel/inbound-media';
import { countedInbound, inboundOutcomeName } from '~/lib/channel/inbound-outcome';
import {
  type InboundRouteDeps,
  type InboundRouteOutcome,
  routeInboundText,
} from '~/lib/channel/inbound-route';
import { finishBurstText, rememberBurstText } from '~/lib/channel/intake/inbound-burst';
import { countUncapturedLedgerRows, readCapturedSends } from '~/lib/channel/preview-capture-store';
import { previewFakeInboundRefusal } from '~/lib/channel/preview-capture-transport';
import {
  type GroupCaptureSink,
  PREVIEW_CHAT_PREFIX,
  databaseGroupCaptureSink,
  isFictionalAppleId,
  previewGroupCaptureOpen,
} from '~/lib/channel/preview-linq-capture';
import { httpsMediaUrl } from '~/lib/channel/public-url';
import { isSyntheticProbeNumber, normalizePhoneE164 } from '~/lib/channels/phone';

/**
 * VIL-466 · Preview-only fake inbound door for fake-family proof runs.
 *
 * A fake family "texts" Hale by POSTing here, and the text runs the same
 * `routeInboundText` the Linq door runs: intake, provision (source code
 * included), and the conversation router. Replies leave through the capture
 * transport and are read back from GET, word for word. No Linq, no phone.
 *
 * Gated exactly like the capture transport, plus its own secret:
 *   - VERCEL_ENV is exactly `preview` (never production, never local);
 *   - PREVIEW_CAPTURE_TRANSPORT is exactly `on`, so every reply is captured;
 *   - no LINQ_API_KEY, LINQ_FROM_E164 or LINQ_WEBHOOK_SECRET is set, so this
 *     door can never sit beside a real phone door;
 *   - PREVIEW_FAKE_INBOUND_SECRET is set and the request carries it as a bearer.
 * The sender must be in the fictional +1 437-555 probe range, or an Apple ID
 * email on a domain RFC 2606 reserves (VIL-881), so no real family can be
 * created or reached through it. An email sender always arrives as iMessage,
 * the only way Linq delivers one.
 *
 * Outside Preview every route answers a plain, empty 404, so a production deploy
 * gives no sign the door exists. On Preview a refusal is the same empty 404,
 * never a line a parent would read.
 */

type Env = Readonly<Record<string, string | undefined>>;

export { previewFakeInboundRefusal };

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function authorized(req: Request, env: Env): boolean {
  const secret = (env.PREVIEW_FAKE_INBOUND_SECRET ?? '').trim();
  const header = req.headers.get('authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!secret || !given) return false;
  return timingSafeEqual(digest(secret), digest(given));
}

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

export function fakeSender(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const phone = normalizePhoneE164(raw);
  return phone && isSyntheticProbeNumber(phone) ? phone : null;
}

/** VIL-881 · an Apple ID email sender, only on a reserved domain, as the handle Linq gives. */
export function fakeEmailSender(raw: unknown): string | null {
  return typeof raw === 'string' && isFictionalAppleId(raw) ? raw.trim() : null;
}

const MAX_MEDIA = 8;

export function readMedia(raw: unknown): InboundMediaPart[] | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MEDIA) return 'invalid';
  const parts: InboundMediaPart[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return 'invalid';
    const { url, mime } = item as { url?: unknown; mime?: unknown };
    const safe = typeof url === 'string' ? httpsMediaUrl(url) : null;
    if (!safe) return 'invalid';
    const m = typeof mime === 'string' ? mime : null;
    // Same classifier as the Linq door, so a fake voice memo (audio/*) reads as `audio`
    // when LINQ_VOICE_MEMOS_ENABLED is on (VIL-476).
    const classified = classifyInboundMedia(m, safe, null);
    const kind = classified;
    parts.push({ kind, url: safe, mime: m });
  }
  return parts;
}

interface Gate {
  env?: Env;
}

/** The same empty 404 an unknown path earns: no body, no reason, no JSON type. */
function plainNotFound(): Response {
  return new Response(null, { status: 404 });
}

/** The four gates and the bearer, shared by every Preview-only route (VIL-466). */
export function previewRouteGate(req: Request, env: Env): Response | null {
  const refusal = previewFakeInboundRefusal(env);
  if (refusal === 'not_preview') return plainNotFound();
  if (refusal) return plainNotFound();
  if (!authorized(req, env)) return json({ error: 'forbidden' }, 403);
  return null;
}

/**
 * The shared fake-door turn: one fictional sender, the same `routeInboundText` the
 * Linq door runs. Preview calls this. The production probe does not: it stores
 * the inbound event and the drain runs the turn. The caller has already checked
 * the sender and chosen SMS or a captured iMessage chat.
 */
export async function deliverFakeInboundTurn(
  deps: InboundRouteDeps,
  turn: {
    from: string;
    text: string;
    media: InboundMediaPart[] | null;
    imessageChatId: string | null;
    providerId: string;
  },
): Promise<{ outcome: InboundRouteOutcome; providerId: string }> {
  const outcome = await routeInboundText(deps, {
    from: turn.from,
    ...(turn.imessageChatId
      ? { transport: 'imessage' as const, chatId: turn.imessageChatId, isGroup: false }
      : { transport: 'sms' as const }),
    body: turn.text,
    providerId: turn.providerId,
    receivedAt: deps.now?.() ?? new Date(),
    ...(turn.media ? { media: turn.media } : {}),
  });
  return { outcome, providerId: turn.providerId };
}

/**
 * POST { from, text, media?: [{ url, mime }] }. `text` may be empty when a photo
 * is attached. Answers with the router's outcome and the provider id it used.
 */
export async function handlePreviewFakeInbound(
  req: Request,
  deps: InboundRouteDeps & Gate & { groupSink?: GroupCaptureSink },
): Promise<Response> {
  const env = deps.env ?? process.env;
  const shut = previewRouteGate(req, env);
  if (shut) return shut;

  let payload: { from?: unknown; text?: unknown; media?: unknown; imessage?: unknown };
  try {
    payload = (await req.json()) as typeof payload;
  } catch {
    return json({ error: 'malformed' }, 400);
  }
  const email = fakeEmailSender(payload.from);
  const from = email ?? fakeSender(payload.from);
  if (!from) return json({ error: 'sender_not_fictional' }, 400);
  const text = typeof payload.text === 'string' ? payload.text : '';
  const media = readMedia(payload.media);
  if (media === 'invalid') return json({ error: 'media_invalid' }, 400);
  if (!text.trim() && !media) return json({ error: 'empty' }, 400);

  // VIL-497 — `imessage: true` arrives as a Linq 1:1 in a fake chat (captured, never
  // sent), so iMessage-only replies (experience cards) can be proven. Needs group
  // capture open (same gates as the other fake-chat doors); otherwise refused.
  let imessageChatId: string | null = null;
  if (payload.imessage === true || email) {
    if (!previewGroupCaptureOpen(env)) return json({ error: 'imessage_capture_closed' }, 409);
    imessageChatId = `${PREVIEW_CHAT_PREFIX}direct-${createHash('sha256').update(from).digest('hex').slice(0, 16)}`;
  }

  const providerId = `preview-inbound-${randomUUID()}`;
  await rememberBurstText(deps.database, { from, text, providerId });
  if (imessageChatId) {
    // VIL-472 — the fake 1:1 chat's inbound is recorded like a group's, so a tapback or
    // sticker Hale peels onto this message resolves to the fake chat and is captured.
    const sink = deps.groupSink ?? databaseGroupCaptureSink(deps.database);
    await sink.record({
      chatId: imessageChatId,
      kind: 'roster',
      method: 'POST',
      path: '/preview/inbound',
      body: { messageId: providerId, from, text },
      handles: [from],
      providerMessageId: null,
    });
  }
  let routed: Awaited<ReturnType<typeof deliverFakeInboundTurn>>;
  try {
    routed = await deliverFakeInboundTurn(deps, {
      from,
      text,
      media,
      imessageChatId,
      providerId,
    });
  } finally {
    await finishBurstText(deps.database, providerId, new Date());
  }
  deps.log.info(
    { outcome: inboundOutcomeName(routed.outcome), providerId: routed.providerId },
    'preview fake inbound: routed',
  );
  await deps.countOutcome(...countedInbound(routed.outcome));
  return json({
    outcome: inboundOutcomeName(routed.outcome),
    providerId: routed.providerId,
    ...(imessageChatId ? { chatId: imessageChatId } : {}),
  });
}

/** GET ?to=+1437555XXXX — every captured reply to that fictional number, oldest first. */
export async function handlePreviewCapturedRead(
  req: Request,
  deps: Pick<InboundRouteDeps, 'database'> & Gate,
): Promise<Response> {
  const env = deps.env ?? process.env;
  const shut = previewRouteGate(req, env);
  if (shut) return shut;
  const to = fakeSender(new URL(req.url).searchParams.get('to'));
  if (!to) return json({ error: 'sender_not_fictional' }, 400);
  const sends = await readCapturedSends(deps.database, to);
  const uncapturedLedgered = await countUncapturedLedgerRows(deps.database);
  // `count` is what the proof compares with the replies it expected; a nonzero
  // `uncapturedLedgered` means a send was ledgered as captured but never persisted.
  return json({ to, count: sends.length, uncapturedLedgered, sends });
}
