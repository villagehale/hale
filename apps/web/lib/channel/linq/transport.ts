import { createHash, randomUUID } from 'node:crypto';
import { hasGarbledText } from '@hale/agent';
import { linqRequestTargetsCanaryProbe } from '~/lib/channel/canary/probe';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { ParentTextUnsent, gateParentText } from '~/lib/channel/parent-text-send-gate';
import { previewCaptureRequested } from '~/lib/channel/preview-capture-transport';
import {
  type GroupCaptureSink,
  PreviewGroupCaptureRefused,
  captureLinqCall,
  databaseGroupCaptureSink,
  previewGroupCaptureOpen,
} from '~/lib/channel/preview-linq-capture';
import { proactiveCadence } from '~/lib/channel/proactive/flag';
import {
  ProdProbeCaptureRefused,
  ProdProbeLookupFailed,
  holdProdProbeLinqCall,
  probeCaptureYieldsToVitest,
} from '~/lib/channel/prod-probe-capture';
import {
  liftedUrlSendKey,
  urlOwnBubbleBodies,
  urlOwnBubbleEnabled,
} from '~/lib/channel/url-own-bubble';
import {
  linqApiKey,
  linqFromE164,
  linqVoiceMemosEnabled,
  oneLinqKeyPerMessage,
  parentSendReceiptEnabled,
} from './config';
import { noteGroupReplySent } from './group-reply-tally';

/**
 * VIL-335 — the outbound Linq leg. Raw `fetch`, no SDK. Every partner call
 * lives in this file (the one-door scanner).
 *
 * The v1 reply is one text part into the chat the parent just texted:
 * POST /api/partner/v3/chats/{chatId}/messages with `{ message: { parts } }`,
 * threaded under the inbound bubble when we have its message id. Mark-as-read
 * is the same client. Tapbacks, link parts, the contact card, groups, polls,
 * and effects are the same client; product moments call them from the sibling
 * modules, not from a door that has not decided to.
 *
 * https://docs.linqapp.com/guides/messaging/sending-messages/
 *
 * Privacy (rule #1): the body and the chat id are arguments, never log lines.
 * A refusal carries Linq's numeric code and the HTTP status only — the error
 * `message` field can echo the text we sent.
 */

const LINQ_API_BASE = 'https://api.linqapp.com/api/partner/v3';

/** Inside Linq's webhook timeout (LINQ_WEBHOOK_TIMEOUT_MS, signature.ts) when a keyword
 * ack sends inline, and short enough that a hung partner fails the turn instead of holding
 * the instance. */
export const SEND_TIMEOUT_MS = 8_000;

const TEXT_MAX = 10_000;
const LINK_MAX = 2_048;

/**
 * A Linq refusal. `code` is Linq's numeric code when they sent one, otherwise a
 * name (`not_configured`, `media_unsupported`, `missing_chat_id`, `timeout`).
 * `permanent` means a retry would earn the same refusal.
 */
export class LinqSendError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly permanent: boolean;
  /** Retry-After on a rate limit, when Linq sent one (VIL-226, cadence armed only). */
  readonly retryAfterMs: number | null;

  constructor(
    code: string,
    httpStatus: number,
    permanent: boolean,
    retryAfterMs: number | null = null,
  ) {
    super(`linq send failed: ${code}`);
    this.name = 'LinqSendError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.permanent = permanent;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * VIL-683 · THE ONE SEND SEAM FOR GARBLED TEXT. Every text that reaches a parent leaves as a
 * Linq text part (assertParts), an edit, a poll option or an experience card's copy, and
 * each is checked here before any fetch. A garbled text is a model failure: a permanent refusal named `garbled_text`,
 * so each caller's refusal handling ledgers it and sends nothing in its place. The writer
 * was already asked once more at the model seam (@hale/agent forceToolJson and runAgent).
 * Logged by code only, never the words (rule #1).
 */
export const GARBLED_TEXT = 'garbled_text';

/** Also called on every text of a set before its first is sent (sendTexts, the router's
 * reply set, the intake map), so a set with one garbled text sends none of them. */
export function refuseGarbledText(text: string): void {
  if (!hasGarbledText(text)) return;
  console.warn({ code: GARBLED_TEXT }, 'linq: garbled text refused — not sent');
  throw new LinqSendError(GARBLED_TEXT, 0, true);
}

/** VIL-758 · stopped at Hale's own door before any fetch, and worth another try. */
export const HELD_CONSENT_UNENDED = 'held_consent_unended';

/** The statuses that prove Linq rejected the request, rather than took it and answered badly. */
const LINQ_CERTAIN_REFUSALS: ReadonlySet<number> = new Set([400, 401, 403, 404, 422]);

/**
 * Did Linq certainly not take this text? `permanent` answers another question (would a retry
 * earn the same answer), and a 408, 409 or 425 can follow a request Linq took. Status 0 is a
 * refusal raised before any fetch only when it is also permanent: a timeout or a network error
 * is status 0 and not permanent, and may have landed.
 */
export function linqRefusedForCertain(err: unknown): boolean {
  if (!(err instanceof LinqSendError) || !err.permanent) return false;
  return err.httpStatus === 0 || LINQ_CERTAIN_REFUSALS.has(err.httpStatus);
}

/**
 * A Linq answer that does not prove the text stayed home, while the receipt flag is on.
 * The caller must not send a second bubble, including an apology, in its place.
 */
export function linqSendMayHaveLanded(err: unknown): boolean {
  if (!parentSendReceiptEnabled()) return false;
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current != null; depth += 1) {
    if (current instanceof LinqSendError) {
      return current.code !== HELD_CONSENT_UNENDED && !linqRefusedForCertain(current);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * VIL-226 · the in-call rate-limit retry rides PROACTIVE_CADENCE. Unset, a 429 is
 * today's refusal: one attempt, not retried.
 *
 * VIL-705 · the idempotency key does not. It names the send in every cadence,
 * including `off`, so rolling the flag back does not drop duplicate-send protection.
 */
function cadenceArmed(): boolean {
  return proactiveCadence() !== 'off';
}

/** Linq's rate limit: HTTP 429, or its own error 1007. */
const LINQ_RATE_LIMIT_CODE = '1007';
/** The longest Retry-After a send waits out in-call; a longer one is handed back. */
const IN_CALL_RETRY_MAX_MS = 1_000;

/** A rate limit is not permanent, but asking again right away only earns another. */
export function isLinqRateLimit(err: LinqSendError): boolean {
  return err.httpStatus === 429 || err.code === LINQ_RATE_LIMIT_CODE;
}

/**
 * VIL-611 · Linq's `message.idempotency_key` for one send. It names the send, never its
 * words: Linq drops a reused key as a duplicate, so a key built from the text would drop
 * the second of two sends that happen to say the same thing. A caller that owns the
 * send's identity (its ledger row, or its dedupe key plus leg) passes it as `sendKey`, so
 * a redelivered retry of that send is the same key. Without one, each call is its own
 * send. Hashed either way: Hale's ids stay out of Linq, and the key fits Linq's 255.
 */
function linqSendKey(sendKey: string | undefined): string {
  return createHash('sha256')
    .update(sendKey ?? randomUUID())
    .digest('hex');
}

function retryAfterMsOf(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds) * 1000;
  const at = Date.parse(header);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - Date.now());
}

/** Standard iMessage tapbacks. `custom` carries the emoji in `customEmoji`. */
export const LINQ_TAPBACKS = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'] as const;
export type LinqTapback = (typeof LINQ_TAPBACKS)[number];

/** VIL-474 · iMessage text decorations. Linq ignores them on RCS and SMS, so
 * those recipients get the same words, plain. */
export const LINQ_TEXT_STYLES = ['bold', 'italic', 'strikethrough', 'underline'] as const;
export const LINQ_TEXT_ANIMATIONS = [
  'big',
  'small',
  'shake',
  'nod',
  'explode',
  'ripple',
  'bloom',
  'jitter',
] as const;
export type LinqTextStyle = (typeof LINQ_TEXT_STYLES)[number];
export type LinqTextAnimation = (typeof LINQ_TEXT_ANIMATIONS)[number];

/** `range` is [start, end) in UTF-16 code units of the part's `value`, and each
 * decoration carries exactly one of `style` or `animation`. */
export type LinqTextDecoration =
  | { range: readonly [number, number]; style: LinqTextStyle; animation?: never }
  | { range: readonly [number, number]; animation: LinqTextAnimation; style?: never };

export type LinqOutboundPart =
  | { type: 'text'; value: string; decorations?: readonly LinqTextDecoration[]; mention?: string }
  | { type: 'media'; url: string }
  | { type: 'media'; attachmentId: string }
  | { type: 'link'; value: string };

/** Linq refused the mention: not a group (2023), gone from the chat (2015),
 * or a handle that was never in it (1004). The answer still goes out. */
const MENTION_REFUSED = new Set(['2023', '2015', '1004']);

/** Thread a follow-up under a message the parent already has. `partIndex` is
 * 0-based and optional — Linq defaults it to the first part. */
export interface LinqReplyTarget {
  messageId: string;
  partIndex?: number;
}

/** A presence or card call that must not fail the turn it decorates. */
export type LinqEffectResult =
  | { status: 'accepted' }
  | { status: 'not_configured' }
  | { status: 'refused'; code: string; httpStatus: number; permanent: boolean }
  | { status: 'unreachable'; reason: 'timeout' | 'network' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function linqErrorCode(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.error)) return null;
  const code = payload.error.code;
  if (typeof code === 'number' || typeof code === 'string') return String(code);
  return null;
}

/** The message id on a 2xx, across the send-to-chat shape (`message.id`) and the
 * create-chat shape (`last_message.id`). Null when the body does not carry one. */
export function readLinqMessageId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  for (const key of ['message', 'last_message'] as const) {
    const message = payload[key];
    if (isRecord(message) && typeof message.id === 'string' && message.id) return message.id;
  }
  return null;
}

type LinqHttpResult = {
  status: number;
  payload: unknown;
  code: string;
  permanent: boolean;
  ok: boolean;
  retryAfterMs: number | null;
};

let groupSinkOverride: GroupCaptureSink | null = null;

/** Test seam: route captured group calls to an in-memory sink. */
export function setPreviewGroupCaptureSinkForTest(sink: GroupCaptureSink | null): void {
  groupSinkOverride = sink;
}

function groupCaptureSink(): GroupCaptureSink {
  return groupSinkOverride ?? databaseGroupCaptureSink();
}

/**
 * A 2xx in Linq's shape for a probe chat that does not exist there. `chats` is
 * empty, so a lookup says there is no chat. `message.id` and `chat.message.id`
 * are what the send and create readers require. Nothing is fetched.
 */
function heldCanaryProbeResult(): LinqHttpResult {
  const messageId = 'canary-held';
  return {
    ok: true,
    status: 200,
    code: 'ok',
    permanent: false,
    retryAfterMs: null,
    payload: {
      id: messageId,
      success: true,
      message: { id: messageId },
      chat: { id: 'canary-held', is_group: false, message: { id: messageId } },
      chats: [],
    },
  };
}

async function linqRequest(input: {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  fetch?: typeof fetch;
}): Promise<LinqHttpResult> {
  // VIL-466 · a Preview capture run never reaches Linq, whatever else is set. Every
  // partner call (1:1, group, tapback, typing, poll, contact card) passes here, so a
  // send the capture transport does not own is refused, permanently, before any fetch.
  // VIL-466 groups · with PREVIEW_CAPTURE_GROUPS also on, a fake group's call is
  // captured (preview-linq-capture.ts) and answered in Linq's shape; anything else,
  // or any call outside a `preview-chat-` chat, stays refused before any fetch.
  if (previewCaptureRequested()) {
    if (!previewGroupCaptureOpen()) throw new LinqSendError('preview_capture', 0, true);
    let captured: { status: number; payload: unknown };
    try {
      captured = await captureLinqCall(input, groupCaptureSink());
    } catch (err) {
      if (err instanceof PreviewGroupCaptureRefused) {
        throw new LinqSendError(`preview_${err.reason}`, 0, true);
      }
      throw err;
    }
    return { ok: true, code: 'ok', permanent: false, retryAfterMs: null, ...captured };
  }
  // A coach-path probe addresses a chat Linq does not have. Sending, typing,
  // marking read, or reacting there returns 1005, and the turn then has no
  // reply to judge. Answer in Linq's shape and do not fetch. The flag off, and
  // any other chat, fetch as before.
  if (linqRequestTargetsCanaryProbe(input)) return heldCanaryProbeResult();
  // A probe household's chat is held whether or not the door is on. A lookup
  // that fails is retried and is not sent, so a real family's reply is not
  // dropped and a probe household is not handed to Linq. Vitest, with the door
  // off, still fetches so existing suites can watch the phone door.
  if (!probeCaptureYieldsToVitest()) {
    try {
      const held = await holdProdProbeLinqCall(input);
      if (held) {
        return { ok: true, code: 'ok', permanent: false, retryAfterMs: null, ...held };
      }
    } catch (err) {
      if (err instanceof ProdProbeLookupFailed) {
        throw new LinqSendError('prod_probe_lookup_failed', 0, false);
      }
      if (err instanceof ProdProbeCaptureRefused) {
        throw new LinqSendError(`prod_probe_${err.reason}`, 0, true);
      }
      throw err;
    }
  }
  const apiKey = linqApiKey();
  if (!apiKey) throw new LinqSendError('not_configured', 0, true);

  const doFetch = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  let response: Response;
  try {
    response = await doFetch(`${LINQ_API_BASE}${input.path}`, {
      method: input.method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(input.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: input.body !== undefined ? JSON.stringify(input.body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    throw new LinqSendError(aborted ? 'timeout' : 'network', 0, false);
  } finally {
    clearTimeout(timer);
  }

  const payload: unknown = response.status === 204 ? null : await response.json().catch(() => null);
  const code = linqErrorCode(payload) ?? `http_${response.status}`;
  const rateLimited = response.status === 429 || (cadenceArmed() && code === LINQ_RATE_LIMIT_CODE);
  const permanent = response.status >= 400 && response.status < 500 && !rateLimited;
  return {
    ok: response.ok,
    status: response.status,
    payload,
    code,
    permanent,
    retryAfterMs:
      rateLimited && cadenceArmed() ? retryAfterMsOf(response.headers.get('retry-after')) : null,
  };
}

/**
 * GET /webhook-subscriptions. No key is `unconfigured` and does not fetch.
 * Any transport failure is `unreachable` — the health probe must not throw.
 */
export async function listLinqWebhookSubscriptions(
  fetchImpl?: typeof fetch,
): Promise<
  { status: 'unconfigured' } | { status: 'unreachable' } | { status: 'ok'; payload: unknown }
> {
  if (!linqApiKey()) return { status: 'unconfigured' };
  try {
    const result = await linqRequest({
      method: 'GET',
      path: '/webhook-subscriptions',
      fetch: fetchImpl,
    });
    if (!result.ok) return { status: 'unreachable' };
    return { status: 'ok', payload: result.payload };
  } catch {
    return { status: 'unreachable' };
  }
}

/** Typing, and anything else whose failure must be a named result rather than a
 * lost reply. Throws only on a bug. */
async function linqEffect(input: {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  try {
    const result = await linqRequest(input);
    if (!result.ok) {
      return {
        status: 'refused',
        code: result.code,
        httpStatus: result.status,
        permanent: result.permanent,
      };
    }
    return { status: 'accepted' };
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unreachable', reason: err.code };
    }
    throw err;
  }
}

function wirePart(part: LinqOutboundPart): Record<string, unknown> {
  if (part.type === 'text') {
    const mention = part.mention ? { mention: part.mention } : {};
    if (!part.decorations || part.decorations.length === 0) {
      return { type: 'text', value: part.value, ...mention };
    }
    return {
      type: 'text',
      value: part.value,
      ...mention,
      text_decorations: part.decorations.map((d) =>
        d.style !== undefined
          ? { range: [d.range[0], d.range[1]], style: d.style }
          : { range: [d.range[0], d.range[1]], animation: d.animation },
      ),
    };
  }
  if (part.type === 'link') return { type: 'link', value: part.value };
  if ('attachmentId' in part && part.attachmentId) {
    return { type: 'media', attachment_id: part.attachmentId };
  }
  if ('url' in part && part.url) return { type: 'media', url: part.url };
  throw new LinqSendError('invalid_parts', 400, true);
}

function overlaps(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] < b[1] && b[0] < a[1];
}

/** Linq's decoration rules, checked before the partner sees them: a range inside
 * the text (UTF-16, which is JS string length), exactly one of style or animation
 * from Linq's lists, and an animation that overlaps nothing else. Styles may stack. */
function assertDecorations(value: string, decorations: readonly LinqTextDecoration[]): void {
  for (const d of decorations) {
    const [start, end] = d.range;
    const inRange =
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      end > start &&
      end <= value.length;
    const hasStyle = d.style !== undefined;
    const hasAnimation = d.animation !== undefined;
    const known = hasStyle
      ? (LINQ_TEXT_STYLES as readonly string[]).includes(d.style as string)
      : (LINQ_TEXT_ANIMATIONS as readonly string[]).includes(d.animation as string);
    if (!inRange || hasStyle === hasAnimation || !known) {
      throw new LinqSendError('invalid_decoration', 400, true);
    }
  }
  for (const [i, a] of decorations.entries()) {
    for (const b of decorations.slice(i + 1)) {
      if ((a.animation !== undefined || b.animation !== undefined) && overlaps(a.range, b.range)) {
        throw new LinqSendError('invalid_decoration', 400, true);
      }
    }
  }
}

/** Linq rejects a link preview that shares a message with anything else, and
 * rejects two text parts in a row. Checked here so a caller finds out before
 * the partner does. */
function assertParts(parts: readonly LinqOutboundPart[]): void {
  if (parts.length === 0 || parts.length > 100) {
    throw new LinqSendError('invalid_parts', 400, true);
  }
  const linkCount = parts.filter((part) => part.type === 'link').length;
  if (linkCount > 0 && parts.length !== 1) {
    throw new LinqSendError('link_not_alone', 400, true);
  }
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i]?.type === 'text' && parts[i - 1]?.type === 'text') {
      throw new LinqSendError('consecutive_text', 400, true);
    }
  }
  for (const part of parts) {
    if (part.type === 'text' && (part.value.length === 0 || part.value.length > TEXT_MAX)) {
      throw new LinqSendError('invalid_parts', 400, true);
    }
    if (part.type === 'text') refuseGarbledText(part.value);
    if (part.type === 'text' && part.decorations) {
      assertDecorations(part.value, part.decorations);
    }
    if (part.type === 'link' && (part.value.length === 0 || part.value.length > LINK_MAX)) {
      throw new LinqSendError('invalid_parts', 400, true);
    }
  }
}

/**
 * Send parts into an existing chat. `replyTo` threads the message under a
 * previous one. Link parts must be the only part — they render as a rich
 * preview. Media is a public `url` or a pre-uploaded `attachmentId`.
 */
export async function sendLinqParts(input: {
  chatId: string;
  parts: readonly LinqOutboundPart[];
  replyTo?: LinqReplyTarget;
  /** iMessage only; Linq ignores this on SMS and RCS. */
  effect?: LinqMessageEffect;
  /** The caller's identity for this one send (see `linqSendKey`). */
  sendKey?: string;
  fetch?: typeof fetch;
}): Promise<{ providerMessageId: string }> {
  // Send gate: a blocked parent text is replaced, or not sent when this turn
  // already sent its one correction.
  const gatedParts: LinqOutboundPart[] = [];
  for (const part of input.parts) {
    if (part.type !== 'text') {
      gatedParts.push(part);
      continue;
    }
    const value = await gateParentText(part.value);
    if (value === null) continue;
    gatedParts.push(value === part.value ? part : { type: 'text' as const, value });
  }
  if (gatedParts.length === 0) throw new ParentTextUnsent();
  const gated = { ...input, parts: gatedParts };
  assertParts(gated.parts);
  if (gated.replyTo && !gated.replyTo.messageId) {
    throw new LinqSendError('invalid_parts', 400, true);
  }
  const message: Record<string, unknown> = { parts: gated.parts.map(wirePart) };
  if (gated.replyTo) {
    message.reply_to = {
      message_id: gated.replyTo.messageId,
      ...(gated.replyTo.partIndex !== undefined ? { part_index: gated.replyTo.partIndex } : {}),
    };
  }
  if (gated.effect) {
    message.effect = { type: gated.effect.type, name: gated.effect.name };
  }
  const armed = cadenceArmed();
  message.idempotency_key = linqSendKey(gated.sendKey);
  const send = () =>
    linqRequest({
      method: 'POST',
      path: `/chats/${encodeURIComponent(gated.chatId)}/messages`,
      body: { message },
      fetch: gated.fetch,
    });
  let result = await send();
  // One in-call retry of a rate limit, with the same key, when Linq's wait is short.
  // A longer wait is handed back on the error for the caller's own retry.
  if (
    armed &&
    !result.ok &&
    result.retryAfterMs !== null &&
    result.retryAfterMs <= IN_CALL_RETRY_MAX_MS
  ) {
    await new Promise((resolve) => setTimeout(resolve, result.retryAfterMs ?? 0));
    result = await send();
  }
  if (!result.ok) {
    throw new LinqSendError(result.code, result.status, result.permanent, result.retryAfterMs);
  }
  const providerMessageId = readLinqMessageId(result.payload);
  if (!providerMessageId) throw new LinqSendError('missing_message_id', result.status, false);
  noteGroupReplySent(gated.chatId, providerMessageId);
  return { providerMessageId };
}

/**
 * VIL-480 · A Linq experience: a native card Linq's own iMessage app renders (no Hale
 * Messages extension, no team/bundle id). The card is the whole message, so the body
 * is `{ message: { experience } }` and never carries `parts`. One recipient per send.
 * https://docs.linqapp.com/channel/imessage/guides/messaging/experiences/
 */
export interface LinqExperienceWire {
  name: string;
  action: string;
  params: Record<string, string>;
}

export async function sendLinqExperience(input: {
  chatId: string;
  experience: LinqExperienceWire;
  /** The caller's identity for this one send (see `linqSendKey`). */
  sendKey?: string;
  fetch?: typeof fetch;
}): Promise<{ providerMessageId: string }> {
  if (!input.experience.name || !input.experience.action) {
    throw new LinqSendError('invalid_experience', 400, true);
  }
  for (const value of Object.values(input.experience.params)) refuseGarbledText(value);
  const message = {
    experience: input.experience,
    idempotency_key: linqSendKey(input.sendKey),
  };
  const result = await linqRequest({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/messages`,
    body: { message },
    fetch: input.fetch,
  });
  if (!result.ok) {
    throw new LinqSendError(result.code, result.status, result.permanent, result.retryAfterMs);
  }
  const providerMessageId = readLinqMessageId(result.payload);
  if (!providerMessageId) throw new LinqSendError('missing_message_id', result.status, false);
  noteGroupReplySent(input.chatId, providerMessageId);
  return { providerMessageId };
}

/**
 * One text bubble into an existing chat. `replyTo` threads it under the
 * parent's bubble. A permanent refusal of that target (Linq 4xx) is logged and
 * the same text is sent plain — the answer is what the parent is owed, and a
 * thread target Linq will not accept must not swallow it. A missing key, a
 * local parts rejection, or a retryable outage still throws: those are not
 * "reply_to was the problem".
 *
 * Lit for one key per message, a form whose answer does not prove a refusal (a 409 for a
 * mention in a 1:1, a 408) is followed by the next form under the SAME key, so Linq drops
 * the copy when it already took the first. A certain refusal moves the next form to its own
 * key, and a certain refusal of a later form never hides an unclear earlier one.
 */
export async function sendLinqChatMessage(input: {
  chatId: string;
  text: string;
  /** VIL-474 · iMessage styling the writer chose for ranges of `text`. */
  decorations?: readonly LinqTextDecoration[];
  replyTo?: LinqReplyTarget;
  effect?: LinqMessageEffect;
  /** VIL-475 — one seated participant's handle. Group chats only. Never logged. */
  mention?: string;
  /** The caller's identity for this one send (see `linqSendKey`). */
  sendKey?: string;
  /**
   * Resend without the thread target only when Linq certainly refused the first try
   * ({@link linqRefusedForCertain}). The resend carries its own key, so after a 409, 408 or
   * 425 that may follow a text Linq took it would be a second bubble. The caller retries
   * the same key instead.
   */
  plainResendOnlyIfRefused?: boolean;
  /** Lit for one key per message: every form here keeps `sendKey`, whatever Linq answers,
   * because Linq may already hold it (words after their effect form, a link's text after its
   * preview, a retaken Google card), or because the caller's next send must know the key. */
  keyMayBeTaken?: boolean;
  fetch?: typeof fetch;
}): Promise<{ providerMessageId: string }> {
  // Lit, a URL in this text is its own bubble. Later bubbles drop styling that
  // belonged to the original text. The first bubble keeps the caller's key.
  if (urlOwnBubbleEnabled()) {
    const pieces = urlOwnBubbleBodies(input.text);
    if (pieces.length !== 1 || pieces[0] !== input.text) {
      let first: { providerMessageId: string } | undefined;
      for (const [index, piece] of pieces.entries()) {
        const sendKey = liftedUrlSendKey(input.sendKey, index);
        const sent = await sendLinqChatMessage({
          chatId: input.chatId,
          text: piece,
          ...(index === 0 && input.decorations ? { decorations: input.decorations } : {}),
          ...(index === 0 && input.replyTo ? { replyTo: input.replyTo } : {}),
          ...(index === 0 && input.effect ? { effect: input.effect } : {}),
          ...(index === 0 && input.mention ? { mention: input.mention } : {}),
          ...(sendKey ? { sendKey } : {}),
          ...(input.plainResendOnlyIfRefused ? { plainResendOnlyIfRefused: true } : {}),
          ...(input.keyMayBeTaken ? { keyMayBeTaken: true } : {}),
          ...(input.fetch ? { fetch: input.fetch } : {}),
        });
        if (index === 0) first = sent;
      }
      if (!first) throw new LinqSendError('invalid_parts', 400, true);
      return first;
    }
  }
  const send = (
    replyTo: LinqReplyTarget | undefined,
    mention: string | undefined,
    sendKey: string | undefined,
  ) =>
    sendLinqParts({
      chatId: input.chatId,
      parts: [
        {
          type: 'text',
          value: input.text,
          ...(input.decorations && input.decorations.length > 0
            ? { decorations: input.decorations }
            : {}),
          ...(mention ? { mention } : {}),
        },
      ],
      replyTo,
      effect: input.effect,
      sendKey,
      fetch: input.fetch,
    });
  const oneKey = oneLinqKeyPerMessage();
  const baseKey = input.sendKey ?? (oneKey ? randomUUID() : undefined);
  const resendUnclear = oneKey ? !input.plainResendOnlyIfRefused : !parentSendReceiptEnabled();
  let key = baseKey;
  let unclear: LinqSendError | null = null;
  const nextForm = (err: LinqSendError, form: 'unmentioned' | 'plain'): void => {
    if (oneKey && !linqRefusedForCertain(err)) unclear ??= err;
    const keepsKey = unclear !== null || (oneKey && input.keyMayBeTaken === true);
    if (!keepsKey && baseKey !== undefined) key = `${baseKey}:${form}`;
  };
  try {
    return await send(input.replyTo, input.mention, key);
  } catch (first) {
    let err = first;
    // Keep a valid mention on the unthreaded retry unless Linq refused the mention itself.
    let mentionForRetry = input.mention;
    if (
      input.mention &&
      err instanceof LinqSendError &&
      err.permanent &&
      MENTION_REFUSED.has(err.code) &&
      (resendUnclear || linqRefusedForCertain(err))
    ) {
      // Code and status only. The handle, the body, and the chat id stay out (rule #1).
      console.warn(
        { code: err.code, httpStatus: err.httpStatus },
        'linq: mention refused — sending the answer without a mention',
      );
      mentionForRetry = undefined;
      nextForm(err, 'unmentioned');
      try {
        return await send(input.replyTo, undefined, key);
      } catch (inner) {
        err = inner;
      }
    }
    if (
      !input.replyTo ||
      !(err instanceof LinqSendError) ||
      !err.permanent ||
      err.httpStatus < 400 ||
      ((input.plainResendOnlyIfRefused || !resendUnclear) && !linqRefusedForCertain(err))
    ) {
      throw unclear ?? err;
    }
    // Code and status only. The body and the chat id stay out of the log (rule #1).
    console.warn(
      { code: err.code, httpStatus: err.httpStatus },
      'linq: reply_to refused — sending the answer without a thread target',
    );
    nextForm(err, 'plain');
    try {
      return await send(undefined, mentionForRetry, key);
    } catch (last) {
      throw unclear ?? last;
    }
  }
}

/**
 * VIL-479 · Replace one text part of a message Hale already sent.
 *
 * `PATCH /v3/messages/{messageId}` with `part_index` and the new `text`. iMessage
 * only, text parts only, and Linq keeps the same message id. There is no unsend:
 * this is the correction, and the wording is the caller's — this function sends
 * `text` and nothing else.
 *
 * https://docs.linqapp.com/channel/imessage/api/resources/messages/methods/update/
 */
export async function editLinqMessage(input: {
  messageId: string;
  text: string;
  /** 0-based. Omitted means the first part, which is the only part of a text bubble. */
  partIndex?: number;
  fetch?: typeof fetch;
}): Promise<{ providerMessageId: string }> {
  const partIndex = input.partIndex ?? 0;
  if (
    !input.messageId ||
    input.text.length === 0 ||
    input.text.length > TEXT_MAX ||
    !Number.isInteger(partIndex) ||
    partIndex < 0
  ) {
    throw new LinqSendError('invalid_edit', 400, true);
  }
  const gatedText = await gateParentText(input.text);
  if (gatedText === null) throw new ParentTextUnsent();
  const gated = { ...input, text: gatedText };
  refuseGarbledText(gated.text);
  const result = await linqRequest({
    method: 'PATCH',
    path: `/messages/${encodeURIComponent(gated.messageId)}`,
    body: { text: gated.text, part_index: partIndex },
    fetch: gated.fetch,
  });
  if (!result.ok) {
    throw new LinqSendError(result.code, result.status, result.permanent, result.retryAfterMs);
  }
  const providerMessageId = readLinqMessageId(result.payload) ?? topLevelId(result.payload);
  return { providerMessageId: providerMessageId ?? gated.messageId };
}

function topLevelId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  return typeof payload.id === 'string' && payload.id ? payload.id : null;
}

/**
 * Mark the chat read so the parent's bubble shows a read receipt. iMessage
 * one-to-one only; Linq accepts the call on a group and delivers nothing.
 * Best-effort: a miss is a named result, never a thrown turn.
 *
 * https://docs.linqapp.com/api/resources/chats/methods/mark_as_read/
 */
export function markLinqChatRead(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  return linqEffect({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/read`,
    fetch: input.fetch,
  });
}

/**
 * Show the typing bubble. iMessage only; Linq accepts the call for other
 * protocols and delivers nothing. One call lasts about 85 seconds — refresh
 * every 60 (presence.ts) while the turn is still thinking. Sending a message
 * clears it; stop explicitly when the turn will not send.
 *
 * https://docs.linqapp.com/channel/imessage/api/resources/chats/subresources/typing/methods/start/
 */
export function startLinqTyping(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  return linqEffect({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/typing`,
    fetch: input.fetch,
  });
}

/** Clear the bubble without sending. A message send also clears it; this is
 * the path for a turn that thought and then had nothing to say. */
export function stopLinqTyping(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  return linqEffect({
    method: 'DELETE',
    path: `/chats/${encodeURIComponent(input.chatId)}/typing`,
    fetch: input.fetch,
  });
}

/**
 * Add or remove a tapback on a message the parent already has. Not called from
 * the v1 reply path — a reaction is a product decision, and this helper is the
 * transport for it.
 *
 * https://docs.linqapp.com/api/resources/messages/methods/add_reaction/
 */
export async function reactToLinqMessage(input: {
  messageId: string;
  operation: 'add' | 'remove';
  type: LinqTapback | 'custom';
  customEmoji?: string;
  partIndex?: number;
  fetch?: typeof fetch;
}): Promise<{ accepted: true }> {
  if (input.type === 'custom' && !input.customEmoji?.trim()) {
    throw new LinqSendError('invalid_reaction', 400, true);
  }
  const body: Record<string, unknown> = {
    operation: input.operation,
    type: input.type,
  };
  if (input.type === 'custom' && input.customEmoji) body.custom_emoji = input.customEmoji;
  if (input.partIndex !== undefined) body.part_index = input.partIndex;
  const result = await linqRequest({
    method: 'POST',
    path: `/messages/${encodeURIComponent(input.messageId)}/reactions`,
    body,
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  return { accepted: true };
}

/**
 * Peel one emoji onto a message as a sticker (VIL-472). A peel cannot be removed,
 * and on an SMS or RCS chat Linq refuses it (2029). The caller chooses nothing
 * here: the emoji is the model's.
 *
 * https://docs.linqapp.com/channel/imessage/guides/messaging/stickers/
 */
export async function peelLinqSticker(input: {
  messageId: string;
  emoji: string;
  partIndex?: number;
  fetch?: typeof fetch;
}): Promise<{ accepted: true }> {
  const body: Record<string, unknown> = { operation: 'add', type: 'sticker', emoji: input.emoji };
  if (input.partIndex !== undefined) body.part_index = input.partIndex;
  const result = await linqRequest({
    method: 'POST',
    path: `/messages/${encodeURIComponent(input.messageId)}/reactions`,
    body,
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  return { accepted: true };
}

/**
 * Push the Name and Photo card already configured on the sending line.
 * No request body — the card is the one on the chat's `from` number.
 * iMessage only, and only after at least one outbound. A missing card is
 * HTTP 404 / code 2012. Hale calls this once per Toronto day per chat,
 * after that day's first outbound. The call is silent: no chat bubble.
 *
 * https://docs.linqapp.com/guides/chats/share-contact-card/
 * https://docs.linqapp.com/api/resources/chats/methods/share_contact_card/
 */
export async function shareLinqContactCard(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<{ accepted: true }> {
  const result = await linqRequest({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/share_contact_card`,
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  // A 2xx body that says the share did not happen is a no-op. Callers must not
  // audit it as delivered. An empty 2xx is the documented success (the SDK
  // returns void) and is accepted only after the card was confirmed active.
  if (isRecord(result.payload) && result.payload.success === false) {
    throw new LinqSendError(
      linqErrorCode(result.payload) ?? 'share_noop',
      result.status,
      result.permanent,
    );
  }
  return { accepted: true };
}

/** The chat id on a create-chat body (`chat.id`). Null when the body has none. */
export function readLinqChatId(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.chat)) return null;
  const id = payload.chat.id;
  return typeof id === 'string' && id ? id : null;
}

/** Message id nested under a create-chat body (`chat.message.id`). */
export function readLinqCreatedMessageId(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.chat)) return null;
  return readLinqMessageId({ message: payload.chat.message });
}

export interface LinqPollOptionRef {
  optionId: string;
  text: string;
}

/** The poll envelope: the definition message, and each option id Linq minted. */
export function readLinqPollEnvelope(
  payload: unknown,
): { messageId: string; options: LinqPollOptionRef[] } | null {
  if (!isRecord(payload)) return null;
  const messageId = typeof payload.message_id === 'string' ? payload.message_id : '';
  const poll = payload.poll;
  if (!messageId || !isRecord(poll) || !Array.isArray(poll.options)) return null;
  const options: LinqPollOptionRef[] = [];
  for (const option of poll.options) {
    if (!isRecord(option)) continue;
    const optionId = typeof option.option_id === 'string' ? option.option_id : '';
    const text = typeof option.text === 'string' ? option.text : '';
    if (optionId && text) options.push({ optionId, text });
  }
  if (options.length < 2) return null;
  return { messageId, options };
}

/** A participant Linq listed whose handle could not be read: no caller can place it. */
const UNREADABLE_HANDLE = '';

/** Non-me handles of the people in the chat now, emails included. Linq keeps a person
 * who left listed; only an explicit status `left` or `removed` drops them. Any other
 * status, or none, counts as present, and `left_at` alone never drops anyone: a person
 * added back can carry a stale one, and an audience gate must not lose them. A present
 * record without a readable handle is still someone in the chat, so it is returned as
 * UNREADABLE_HANDLE, which every audience check holds on, rather than skipped.
 * Phones stay in the return value for the caller to hash; this function does not log them. */
export function readLinqChatHandles(payload: unknown): string[] {
  if (!isRecord(payload)) return [];
  const chat = isRecord(payload.chat) ? payload.chat : payload;
  const handles = Array.isArray(chat.handles) ? chat.handles : [];
  const out: string[] = [];
  for (const handle of handles) {
    if (!isRecord(handle)) {
      out.push(UNREADABLE_HANDLE);
      continue;
    }
    if (handle.is_me === true) continue;
    if (handle.status === 'left' || handle.status === 'removed') continue;
    out.push(typeof handle.handle === 'string' ? handle.handle : UNREADABLE_HANDLE);
  }
  return out;
}

/** A Linq timestamp, or null when it is absent or not one. */
function linqTime(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** When Linq says each present handle (as readLinqChatHandles reads them) joined the chat,
 * on Linq's clock, the one a message's sent_at is on. Null when it cannot say: no readable
 * `joined_at`, or a `left_at` that is not before it (added back on a record that kept an
 * earlier join) or cannot be read. A handle listed more than once is null unless every
 * present record gives a time, and then the latest. */
export function readLinqChatJoinedAt(payload: unknown): Map<string, Date | null> {
  const out = new Map<string, Date | null>();
  if (!isRecord(payload)) return out;
  const chat = isRecord(payload.chat) ? payload.chat : payload;
  const handles = Array.isArray(chat.handles) ? chat.handles : [];
  for (const record of handles) {
    if (!isRecord(record) || record.is_me === true) continue;
    if (record.status === 'left' || record.status === 'removed') continue;
    if (typeof record.handle !== 'string') continue;
    const joined = linqTime(record.joined_at);
    const neverLeft = record.left_at === undefined || record.left_at === null;
    const left = linqTime(record.left_at);
    const at = joined && (neverLeft || (left && left < joined)) ? joined : null;
    const before = out.get(record.handle);
    out.set(
      record.handle,
      before === undefined ? at : before && at ? (before > at ? before : at) : null,
    );
  }
  return out;
}

function readLinqChatIsGroup(payload: unknown): boolean | null {
  if (!isRecord(payload)) return null;
  const chat = isRecord(payload.chat) ? payload.chat : payload;
  return typeof chat.is_group === 'boolean' ? chat.is_group : null;
}

/**
 * Open a chat. One `to` handle is a 1:1. Two or more make a group. The
 * request does not set `preferred_service`, so Linq's chain applies to either
 * shape: iMessage, then RCS, then SMS (MMS for a group that cannot stay on
 * iMessage or RCS). The first message cannot contain a link — Linq rejects
 * `link` parts and text that contains a URL on this endpoint. Effects and
 * `reply_to` are likewise refused here.
 *
 * https://docs.linqapp.com/guides/messaging/protocol-selection/
 * https://docs.linqapp.com/guides/chats/group-chats/
 */
export async function createLinqChat(input: {
  from: string;
  to: readonly string[];
  text: string;
  decorations?: readonly LinqTextDecoration[];
  /** The caller's identity for this one send (see `linqSendKey`). Absent: no key is sent. */
  sendKey?: string;
  fetch?: typeof fetch;
}): Promise<{ chatId: string; providerMessageId: string }> {
  if (input.to.length < 1) throw new LinqSendError('invalid_recipients', 400, true);
  const gatedText = await gateParentText(input.text);
  if (gatedText === null) throw new ParentTextUnsent();
  if (!gatedText.trim() || /https?:\/\//i.test(gatedText)) {
    throw new LinqSendError('invalid_parts', 400, true);
  }
  const part: LinqOutboundPart =
    input.decorations && input.decorations.length > 0
      ? { type: 'text', value: gatedText, decorations: input.decorations }
      : { type: 'text', value: gatedText };
  assertParts([part]);
  const result = await linqRequest({
    method: 'POST',
    path: '/chats',
    body: {
      from: input.from,
      to: [...input.to],
      message: {
        parts: [wirePart(part)],
        ...(input.sendKey ? { idempotency_key: linqSendKey(input.sendKey) } : {}),
      },
    },
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  const chatId = readLinqChatId(result.payload);
  const providerMessageId = readLinqCreatedMessageId(result.payload);
  if (!chatId || !providerMessageId) {
    throw new LinqSendError('missing_chat_id', result.status, false);
  }
  return { chatId, providerMessageId };
}

/** Group display name and icon. Linq returns 1006 on a 1:1 chat. */
export async function updateLinqGroupChat(input: {
  chatId: string;
  displayName?: string;
  iconUrl?: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  const body: Record<string, string> = {};
  if (input.displayName) body.display_name = input.displayName;
  if (input.iconUrl) body.group_chat_icon = input.iconUrl;
  if (Object.keys(body).length === 0) {
    return { status: 'refused', code: 'invalid_parts', httpStatus: 400, permanent: true };
  }
  return linqEffect({
    method: 'PUT',
    path: `/chats/${encodeURIComponent(input.chatId)}`,
    body,
    fetch: input.fetch,
  });
}

/**
 * VIL-478 — set a named colour swatch behind a chat. Colour only: no dynamic, no
 * photo. Linq answers 202 (accepted, not applied); the result lands on
 * `chat.background_updated`. Sends no message bubble.
 */
export async function setLinqChatBackground(input: {
  chatId: string;
  variant: 'ice';
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  return linqEffect({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/background`,
    body: { type: 'color', variant: input.variant },
    fetch: input.fetch,
  });
}

/** GET the chat and return the other participants' handles, when Linq says each joined,
 * and whether Linq says it is a group (null when the payload does not say). A miss is
 * named. `joinedAt` is optional for callers that only count who is here; a handle missing
 * from it is one whose join time is unknown. */
export async function listLinqParticipantHandles(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<
  | {
      status: 'ok';
      handles: string[];
      isGroup: boolean | null;
      joinedAt?: ReadonlyMap<string, Date | null>;
    }
  | Exclude<LinqEffectResult, { status: 'accepted' }>
> {
  try {
    const result = await linqRequest({
      method: 'GET',
      path: `/chats/${encodeURIComponent(input.chatId)}`,
      fetch: input.fetch,
    });
    if (!result.ok) {
      return {
        status: 'refused',
        code: result.code,
        httpStatus: result.status,
        permanent: result.permanent,
      };
    }
    return {
      status: 'ok',
      handles: readLinqChatHandles(result.payload),
      isGroup: readLinqChatIsGroup(result.payload),
      joinedAt: readLinqChatJoinedAt(result.payload),
    };
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unreachable', reason: err.code };
    }
    throw err;
  }
}

/**
 * Add a participant to an existing iMessage group. The new handle has to be on
 * the same service as the group; Linq's sandbox also requires they have texted
 * the line first. A refusal is a thrown `LinqSendError` so the caller can name
 * the degrade.
 *
 * https://docs.linqapp.com/guides/chats/group-chats/
 */
export async function addLinqParticipant(input: {
  chatId: string;
  handle: string;
  fetch?: typeof fetch;
}): Promise<{ accepted: true }> {
  if (!input.handle.trim()) throw new LinqSendError('invalid_recipients', 400, true);
  const result = await linqRequest({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/participants`,
    body: { handle: input.handle },
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  return { accepted: true };
}

/** Remove a participant. The group must still have 3 members afterwards. */
export async function removeLinqParticipant(input: {
  chatId: string;
  handle: string;
  fetch?: typeof fetch;
}): Promise<{ accepted: true }> {
  if (!input.handle.trim()) throw new LinqSendError('invalid_recipients', 400, true);
  const result = await linqRequest({
    method: 'DELETE',
    path: `/chats/${encodeURIComponent(input.chatId)}/participants`,
    body: { handle: input.handle },
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  return { accepted: true };
}

/**
 * VIL-477 · Hale leaves a group: Linq removes Hale's own line from the chat.
 * iMessage groups only, with 4+ active participants including Hale (the group
 * must keep 3). Once accepted Hale cannot return unless a member re-adds it, and
 * every later call on the chat answers 409. `participant.removed` fires when done.
 * Never call this without the family's explicit ask (docs/linq-chat-capacity.md).
 *
 * https://docs.linqapp.com/channel/imessage/api/resources/chats/methods/leave_chat/
 */
export function leaveLinqChat(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  return linqEffect({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/leave`,
    fetch: input.fetch,
  });
}

const CONTACT_CARD_ALREADY_ACTIVE = '2014';

/**
 * Create the Name and Photo card on the sending line, or refresh it when one
 * is already active (Linq 409 / 2014). `firstName` is the name iMessage shows.
 * Linq has no organization field. `imageUrl` must be a public HTTPS image;
 * Linq rehosts it. A local path is not a card photo.
 *
 * https://docs.linqapp.com/guides/contact-cards/
 */
export async function setupLinqContactCard(input: {
  phoneNumber: string;
  firstName: string;
  imageUrl: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  if (!input.phoneNumber || !input.firstName || !input.imageUrl.startsWith('https://')) {
    return { status: 'refused', code: 'invalid_contact_card', httpStatus: 400, permanent: true };
  }
  const body = {
    first_name: input.firstName,
    phone_number: input.phoneNumber,
    image_url: input.imageUrl,
  };
  try {
    const created = await linqRequest({
      method: 'POST',
      path: '/contact_card',
      body,
      fetch: input.fetch,
    });
    if (created.ok) return contactCardActive(created.payload, input.phoneNumber);
    // Create is one-time. An active card comes back as HTTP 409 / code 2014.
    // A setup that did not finish is 500 / 2022 — call create once more.
    // https://docs.linqapp.com/api/resources/contact_card/methods/create/
    let conflict = created;
    if (conflict.code === '2022') {
      const retried = await linqRequest({
        method: 'POST',
        path: '/contact_card',
        body,
        fetch: input.fetch,
      });
      if (retried.ok) return contactCardActive(retried.payload, input.phoneNumber);
      conflict = retried;
    }
    const alreadyActive = conflict.code === CONTACT_CARD_ALREADY_ACTIVE || conflict.status === 409;
    if (!alreadyActive) {
      return {
        status: 'refused',
        code: conflict.code,
        httpStatus: conflict.status,
        permanent: conflict.permanent,
      };
    }
    const patched = await linqRequest({
      method: 'PATCH',
      path: `/contact_card?phone_number=${encodeURIComponent(input.phoneNumber)}`,
      body: { first_name: input.firstName, image_url: input.imageUrl },
      fetch: input.fetch,
    });
    if (!patched.ok) {
      return {
        status: 'refused',
        code: patched.code,
        httpStatus: patched.status,
        permanent: patched.permanent,
      };
    }
    return contactCardActive(patched.payload, input.phoneNumber);
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unreachable', reason: err.code };
    }
    throw err;
  }
}

/**
 * True only when this payload says the card for `phoneNumber` is live.
 * A missing `is_active` is not live: Linq stores the card inactive first, and
 * a 2xx with no flag used to be treated as applied.
 */
export function contactCardIsLive(payload: unknown, phoneNumber: string): boolean {
  const want = phoneNumber.trim();
  for (const card of readContactCards(payload)) {
    if (card.isActive !== true) continue;
    if (!card.phone || card.phone === want) return true;
  }
  return false;
}

function readContactCards(
  payload: unknown,
): { phone: string | null; isActive: boolean | null; firstName: string | null }[] {
  const readOne = (card: Record<string, unknown>) => ({
    phone: typeof card.phone_number === 'string' ? card.phone_number : null,
    isActive: typeof card.is_active === 'boolean' ? card.is_active : null,
    firstName:
      typeof card.first_name === 'string' && card.first_name.length > 0 ? card.first_name : null,
  });
  if (!isRecord(payload)) return [];
  if (Array.isArray(payload.contact_cards)) {
    return payload.contact_cards.flatMap((card) => (isRecord(card) ? [readOne(card)] : []));
  }
  if (!('is_active' in payload) && !('phone_number' in payload)) return [];
  return [readOne(payload)];
}

function liveCardFirstName(payload: unknown, phoneNumber: string): string | null {
  const want = phoneNumber.trim();
  for (const card of readContactCards(payload)) {
    if (card.isActive !== true) continue;
    if (!card.phone || card.phone === want) return card.firstName;
  }
  return null;
}

function contactCardActive(payload: unknown, phoneNumber: string): LinqEffectResult {
  if (contactCardIsLive(payload, phoneNumber)) return { status: 'accepted' };
  return { status: 'refused', code: 'card_inactive', httpStatus: 200, permanent: false };
}

/**
 * Refresh the stored line-card name. A create that returns 201 without Linq
 * code 2014 does not update a name already saved in the partner dashboard.
 */
export async function patchLinqContactCard(input: {
  phoneNumber: string;
  firstName: string;
  imageUrl: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  if (!input.phoneNumber || !input.firstName || !input.imageUrl.startsWith('https://')) {
    return { status: 'refused', code: 'invalid_contact_card', httpStatus: 400, permanent: true };
  }
  try {
    const patched = await linqRequest({
      method: 'PATCH',
      path: `/contact_card?phone_number=${encodeURIComponent(input.phoneNumber)}`,
      body: { first_name: input.firstName, image_url: input.imageUrl },
      fetch: input.fetch,
    });
    if (!patched.ok) {
      return {
        status: 'refused',
        code: patched.code,
        httpStatus: patched.status,
        permanent: patched.permanent,
      };
    }
    return contactCardActive(patched.payload, input.phoneNumber);
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unreachable', reason: err.code };
    }
    throw err;
  }
}

/** GET the card Linq has for this line. Share only after this says active.
 * `firstName` is null when the payload omits it. */
export async function retrieveLinqContactCard(input: {
  phoneNumber: string;
  fetch?: typeof fetch;
}): Promise<
  | { status: 'active'; firstName: string | null }
  | { status: 'inactive' }
  | { status: 'not_configured' }
  | { status: 'refused'; code: string; httpStatus: number }
  | { status: 'unreachable' }
> {
  try {
    const result = await linqRequest({
      method: 'GET',
      path: `/contact_card?phone_number=${encodeURIComponent(input.phoneNumber)}`,
      fetch: input.fetch,
    });
    if (!result.ok) {
      return { status: 'refused', code: result.code, httpStatus: result.status };
    }
    return contactCardIsLive(result.payload, input.phoneNumber)
      ? { status: 'active', firstName: liveCardFirstName(result.payload, input.phoneNumber) }
      : { status: 'inactive' };
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unreachable' };
    }
    throw err;
  }
}

/**
 * Send a poll into a chat that already exists. At least two options. There is
 * no question field — the caller sends the question as its own text first.
 * Returns 202-class acceptance plus the option ids a later vote webhook uses.
 *
 * https://docs.linqapp.com/guides/messaging/polls/
 */
export async function sendLinqPoll(input: {
  chatId: string;
  options: readonly string[];
  idempotencyKey?: string;
  fetch?: typeof fetch;
}): Promise<{ messageId: string; options: LinqPollOptionRef[] }> {
  const texts = input.options.map((option) => option.trim()).filter((option) => option.length > 0);
  if (texts.length < 2) throw new LinqSendError('invalid_poll', 400, true);
  for (const text of texts) refuseGarbledText(text);
  const result = await linqRequest({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/polls`,
    body: {
      poll: {
        options: texts.map((text) => ({ text })),
        ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
      },
    },
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  const envelope = readLinqPollEnvelope(result.payload);
  if (!envelope) throw new LinqSendError('missing_message_id', result.status, false);
  noteGroupReplySent(input.chatId, envelope.messageId);
  return envelope;
}

/** Screen effects. iMessage only; Linq ignores them on SMS and RCS. */
export const LINQ_SCREEN_EFFECTS = [
  'confetti',
  'fireworks',
  'lasers',
  'sparkles',
  'celebration',
  'hearts',
  'love',
  'balloons',
  'happy_birthday',
  'echo',
  'spotlight',
] as const;

/** Bubble effects. `invisible` is invisible ink. */
export const LINQ_BUBBLE_EFFECTS = ['slam', 'loud', 'gentle', 'invisible'] as const;

export type LinqScreenEffect = (typeof LINQ_SCREEN_EFFECTS)[number];
export type LinqBubbleEffect = (typeof LINQ_BUBBLE_EFFECTS)[number];
export type LinqMessageEffect =
  | { type: 'screen'; name: LinqScreenEffect }
  | { type: 'bubble'; name: LinqBubbleEffect };

const SCREEN_EFFECTS: ReadonlySet<string> = new Set(LINQ_SCREEN_EFFECTS);
const BUBBLE_EFFECTS: ReadonlySet<string> = new Set(LINQ_BUBBLE_EFFECTS);

/** True when `value` is a screen or bubble effect Linq will accept. */
export function isLinqMessageEffect(value: unknown): value is LinqMessageEffect {
  if (!value || typeof value !== 'object') return false;
  const record = value as { type?: unknown; name?: unknown };
  if (typeof record.name !== 'string') return false;
  if (record.type === 'screen') return SCREEN_EFFECTS.has(record.name);
  if (record.type === 'bubble') return BUBBLE_EFFECTS.has(record.name);
  return false;
}

/**
 * Send one text with an iMessage effect (VIL-473). The product moment is
 * `applyLinqEffect`: the model chooses the effect, this helper posts it.
 * Cadence and a refused `replyTo` follow {@link sendLinqChatMessage}.
 *
 * https://docs.linqapp.com/guides/messaging/message-effects/
 */
export async function sendLinqEffect(input: {
  chatId: string;
  text: string;
  effect: LinqMessageEffect;
  replyTo?: LinqReplyTarget;
  /** VIL-475 — one seated participant's handle. Group chats only. Never logged. */
  mention?: string;
  /** The caller's identity for this one send (see `linqSendKey`). */
  sendKey?: string;
  fetch?: typeof fetch;
}): Promise<{ providerMessageId: string }> {
  if (!input.text.trim()) throw new LinqSendError('invalid_parts', 400, true);
  return sendLinqChatMessage({
    chatId: input.chatId,
    text: input.text,
    replyTo: input.replyTo,
    effect: input.effect,
    ...(input.mention ? { mention: input.mention } : {}),
    // The words that may follow go under this one key, so no form of the effect leaves it.
    ...(input.sendKey ? { sendKey: input.sendKey, keyMayBeTaken: true } : {}),
    fetch: input.fetch,
  });
}

const URL_IN_TEXT = /https?:\/\//i;

/** First non-group chat on a list payload. Null when the list has none. */
export function readListedDirectChatId(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.chats)) return null;
  for (const chat of payload.chats) {
    if (!isRecord(chat) || chat.is_group === true) continue;
    if (typeof chat.id === 'string' && chat.id) return chat.id;
  }
  return null;
}

export async function findLinqDirectChat(input: {
  from: string;
  to: string;
  fetch?: typeof fetch;
}): Promise<string | null> {
  const params = new URLSearchParams({ from: input.from, to: input.to });
  const result = await linqRequest({
    method: 'GET',
    path: `/chats?${params.toString()}`,
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  return readListedDirectChatId(result.payload);
}

export interface LinqListedMessage {
  fromMe: boolean;
  sentAt: string | null;
}

/** One page of a chat's messages. Null when the body is not a message list. */
export function readLinqMessagePage(payload: unknown): {
  messages: LinqListedMessage[];
  nextCursor: string | null;
} | null {
  if (!isRecord(payload)) return null;
  const rows = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.data)
      ? payload.data
      : null;
  if (!rows) return null;
  const messages: LinqListedMessage[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return null;
    const sent =
      typeof row.sent_at === 'string'
        ? row.sent_at
        : typeof row.created_at === 'string'
          ? row.created_at
          : typeof row.delivered_at === 'string'
            ? row.delivered_at
            : null;
    messages.push({ fromMe: row.is_from_me === true, sentAt: sent });
  }
  const next = payload.next_cursor;
  return { messages, nextCursor: typeof next === 'string' && next ? next : null };
}

const LINQ_MESSAGE_PAGE_CAP = 5;

export async function listLinqChatMessages(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<LinqListedMessage[]> {
  const messages: LinqListedMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < LINQ_MESSAGE_PAGE_CAP; page += 1) {
    // Max page size. A later outbound must be visible before recovery decides to send.
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    const result = await linqRequest({
      method: 'GET',
      path: `/chats/${encodeURIComponent(input.chatId)}/messages?${params.toString()}`,
      fetch: input.fetch,
    });
    if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
    const listed = readLinqMessagePage(result.payload);
    if (!listed) throw new LinqSendError('malformed_chat_messages', result.status, false);
    messages.push(...listed.messages);
    if (!listed.nextCursor) return messages;
    cursor = listed.nextCursor;
  }
  // The thread is longer than the page cap. An unread page is not a clear thread.
  throw new LinqSendError('chat_messages_truncated', 200, false);
}

export type LinqThreadRead = 'clear' | 'answered_by_hand' | 'failed';

/**
 * The 1:1 for this phone, read before a recovery send. No chat is clear.
 * An outbound at or after the session's last inbound is already answered.
 * A missing key or a failed read is `failed`: the caller holds and does not send.
 */
export async function readLinqThreadForRecovery(
  phoneE164: string,
  inboundAt: string | null,
  fetchImpl?: typeof fetch,
): Promise<LinqThreadRead> {
  const from = linqFromE164();
  if (!from || !linqApiKey()) return 'failed';
  let chatId: string | null;
  try {
    chatId = await findLinqDirectChat({ from, to: phoneE164, fetch: fetchImpl });
  } catch {
    return 'failed';
  }
  if (!chatId) return 'clear';
  let messages: LinqListedMessage[];
  try {
    messages = await listLinqChatMessages({ chatId, fetch: fetchImpl });
  } catch {
    return 'failed';
  }
  const inboundMs = inboundAt ? Date.parse(inboundAt) : Number.NaN;
  for (const message of messages) {
    if (!message.fromMe) continue;
    if (!Number.isFinite(inboundMs) || message.sentAt == null) return 'answered_by_hand';
    const sentMs = Date.parse(message.sentAt);
    if (!Number.isFinite(sentMs) || sentMs >= inboundMs) return 'answered_by_hand';
  }
  return 'clear';
}

export type LinqChatService = 'iMessage' | 'SMS' | 'RCS' | 'other';

const LINQ_CHAT_SERVICES: ReadonlySet<string> = new Set(['iMessage', 'SMS', 'RCS']);

/** A service string Linq sent, or `other` for one this code does not know. */
export function linqChatService(value: string): LinqChatService {
  return LINQ_CHAT_SERVICES.has(value) ? (value as LinqChatService) : 'other';
}

/** One page of the account's chats, reduced to what a count needs. Handles and
 * display names never leave the parser (rule #1). */
export interface LinqChatPage {
  chats: Array<{ id: string; isGroup: boolean; service: LinqChatService }>;
  nextCursor: string | null;
}

/** A 2xx whose body is not a chat list. Its own code, so a count can name it. */
export const LINQ_MALFORMED_CHAT_PAGE = 'malformed_chat_page';

/** Null when the payload is not a chat list or a chat carries no id: a page that
 * cannot be counted must not be counted short. */
export function readLinqChatPage(payload: unknown): LinqChatPage | null {
  if (!isRecord(payload) || !Array.isArray(payload.chats)) return null;
  const chats: LinqChatPage['chats'] = [];
  for (const chat of payload.chats) {
    if (!isRecord(chat) || typeof chat.id !== 'string' || !chat.id) return null;
    const service =
      typeof chat.service === 'string' && LINQ_CHAT_SERVICES.has(chat.service)
        ? (chat.service as LinqChatService)
        : 'other';
    chats.push({ id: chat.id, isGroup: chat.is_group === true, service });
  }
  const next = payload.next_cursor;
  return { chats, nextCursor: typeof next === 'string' && next ? next : null };
}

/**
 * GET /chats, one page, for the capacity count (VIL-407). Read-only: it puts
 * nothing on a phone. No `from`/`to`, so it sees every chat the key sees.
 */
export async function listLinqChatsPage(input: {
  limit: number;
  cursor?: string;
  fetch?: typeof fetch;
}): Promise<LinqChatPage> {
  const params = new URLSearchParams({ limit: String(input.limit) });
  if (input.cursor) params.set('cursor', input.cursor);
  const result = await linqRequest({
    method: 'GET',
    path: `/chats?${params.toString()}`,
    fetch: input.fetch,
  });
  if (!result.ok) throw new LinqSendError(result.code, result.status, result.permanent);
  const page = readLinqChatPage(result.payload);
  if (!page) throw new LinqSendError(LINQ_MALFORMED_CHAT_PAGE, result.status, false);
  return page;
}

/**
 * Phone-addressed outbound, the same `ChannelTransport` contract: `to` is a bare E.164.
 *
 * This door is a 1:1 on the Hale line. `preferred_service` is omitted, so
 * Linq selects the protocol
 * (https://docs.linqapp.com/guides/messaging/protocol-selection/):
 *
 * - iMessage when the handset can take it
 * - otherwise RCS
 * - otherwise SMS
 *
 * `preferred_service: "iMessage"` would fail a handset that is not on
 * iMessage. `"SMS"` and `"RCS"` both skip iMessage (RCS if the handset has
 * it, otherwise SMS). Hale leaves the choice to Linq. Which of the three
 * carried a given bubble is the webhook `service` field, not this request.
 *
 * A co-parent group is a different Linq chat: two or more handles on
 * `POST /v3/chats`, then sends into `linq_group_chat_id`. Opening that chat
 * also omits `preferred_service`, so the same chain applies. A group that
 * falls through to SMS is MMS. Adding or removing a participant is
 * iMessage-only; a mixed household is a new chat
 * (https://docs.linqapp.com/channel/imessage/guides/chats/group-chats/).
 *
 * Linq keys the 1:1 on the Hale line plus `to`. Plain text with no URL goes
 * through POST /chats, which sends into the existing chat instead of opening
 * a second thread.
 *
 * A URL or a file needs a chat that already exists. The first message of a
 * new chat cannot contain a link (Linq 1005), and this door does not invent
 * a second bubble to carry one. That refusal is permanent:
 * `link_on_new_chat` or `media_on_new_chat`.
 *
 * https://docs.linqapp.com/api/resources/chats/methods/create/
 */
export function createLinqPhoneTransport(deps: { fetch?: typeof fetch } = {}): ChannelTransport {
  const transport: ChannelTransport = {
    async send({ to, body, mediaUrls, decorations, replyIn, sendKey }) {
      // Lit, a URL in this body is its own send. A URL body otherwise goes out as one
      // Linq message (`sendLinqParts`), which never reaches `sendLinqChatMessage`.
      // The first bubble keeps the caller's key, media, and thread.
      if (urlOwnBubbleEnabled()) {
        const pieces = urlOwnBubbleBodies(body);
        if (pieces.length !== 1 || pieces[0] !== body) {
          let first: Awaited<ReturnType<ChannelTransport['send']>> | undefined;
          for (const [index, piece] of pieces.entries()) {
            const pieceKey = liftedUrlSendKey(sendKey, index);
            const sent = await transport.send({
              to,
              body: piece,
              ...(index === 0 && mediaUrls ? { mediaUrls } : {}),
              ...(index === 0 && decorations ? { decorations } : {}),
              ...(index === 0 && replyIn ? { replyIn } : {}),
              ...(pieceKey ? { sendKey: pieceKey } : {}),
            });
            if (index === 0) first = sent;
          }
          if (!first) throw new LinqSendError('invalid_parts', 400, true);
          return first;
        }
      }
      if (mediaUrls && mediaUrls.length === 0) {
        throw new LinqSendError('invalid_parts', 400, true);
      }
      if (!to.trim() || !body.trim()) {
        throw new LinqSendError('invalid_parts', 400, true);
      }
      const from = linqFromE164();
      if (!from) throw new LinqSendError('not_configured', 0, true);

      // A later answer goes into the ask's own chat, under the message given, but only
      // while that chat is still this parent's 1:1 on this line — found the way a link
      // send finds its chat, by Hale's line and the parent's number now. A number or a
      // line that moved since the ask, no 1:1 at all, or a lookup Linq failed or refused,
      // sends as any other text below, unthreaded, and says why. A thread target Linq
      // refuses is resent plain in that same chat (sendLinqChatMessage).
      if (replyIn) {
        if (mediaUrls) throw new LinqSendError('invalid_parts', 400, true);
        const current = await findLinqDirectChat({ from, to, fetch: deps.fetch }).catch(
          (err: unknown) => {
            if (!(err instanceof LinqSendError)) throw err;
            return err;
          },
        );
        if (current instanceof LinqSendError) {
          console.warn(
            { reason: 'lookup_failed', code: current.code },
            "linq: could not read this parent's 1:1 on this line - sending unthreaded",
          );
        } else if (current === replyIn.chatId) {
          const sent = await sendLinqChatMessage({
            chatId: replyIn.chatId,
            text: body,
            decorations,
            replyTo: { messageId: replyIn.messageId },
            sendKey,
            ...(replyIn.plainResendOnlyIfRefused ? { plainResendOnlyIfRefused: true } : {}),
            fetch: deps.fetch,
          });
          return {
            providerMessageId: sent.providerMessageId,
            transport: 'imessage' as const,
            chatId: replyIn.chatId,
          };
        } else {
          console.warn(
            { reason: current === null ? 'no_direct_chat' : 'chat_moved' },
            "linq: the ask's chat is not this parent's 1:1 on this line - sending unthreaded",
          );
        }
      }

      const media = mediaUrls ?? [];
      const hasUrl = URL_IN_TEXT.test(body);
      if (!hasUrl && media.length === 0) {
        const created = await createLinqChat({
          from,
          to: [to],
          text: body,
          decorations,
          sendKey,
          fetch: deps.fetch,
        });
        return {
          providerMessageId: created.providerMessageId,
          transport: 'imessage' as const,
          chatId: created.chatId,
        };
      }

      const chatId = await findLinqDirectChat({ from, to, fetch: deps.fetch });
      if (!chatId) {
        throw new LinqSendError(hasUrl ? 'link_on_new_chat' : 'media_on_new_chat', 400, true);
      }
      const parts: LinqOutboundPart[] = [
        decorations && decorations.length > 0
          ? { type: 'text', value: body, decorations }
          : { type: 'text', value: body },
      ];
      for (const url of media) parts.push({ type: 'media', url });
      const sent = await sendLinqParts({ chatId, parts, sendKey, fetch: deps.fetch });
      return {
        providerMessageId: sent.providerMessageId,
        transport: 'imessage' as const,
        chatId,
      };
    },
    // VIL-715: into this parent's existing 1:1 only. A number with no 1:1 on this line is
    // refused by name, and an image never opens a chat or reaches a group.
    async sendImage({ to, png, filename }) {
      const from = linqFromE164();
      if (!from) throw new LinqSendError('not_configured', 0, true);
      const chatId = await findLinqDirectChat({ from, to, fetch: deps.fetch });
      if (!chatId) throw new LinqSendError('media_on_new_chat', 400, true);
      const { attachmentId } = await putLinqAttachment({
        bytes: png,
        contentType: 'image/png',
        filename,
        fetch: deps.fetch,
      });
      const sent = await sendLinqParts({
        chatId,
        parts: [{ type: 'media', attachmentId }],
        fetch: deps.fetch,
      });
      return { providerMessageId: sent.providerMessageId, transport: 'imessage' as const, chatId };
    },
  };
  return transport;
}

/**
 * Native iMessage location-request card. 1:1 iMessage only — Linq returns 409
 * for a group (`2016`) or for SMS/RCS (`2017`). The call prompts the parent;
 * it does not return coordinates.
 *
 * https://docs.linqapp.com/channel/imessage/api/resources/chats/subresources/location/methods/request/
 */
export async function requestLinqLocation(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<LinqEffectResult> {
  if (!input.chatId) {
    return { status: 'refused', code: 'missing_chat_id', httpStatus: 400, permanent: true };
  }
  return linqEffect({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/location/request`,
    fetch: input.fetch,
  });
}

/**
 * Current shares in a chat. The street `address` is dropped here: callers
 * receive a city locality or nothing. Coordinates are not returned.
 *
 * https://docs.linqapp.com/channel/imessage/api/resources/chats/subresources/location/methods/retrieve/
 */
export async function retrieveLinqLocation(input: {
  chatId: string;
  fetch?: typeof fetch;
}): Promise<
  | { status: 'locality'; locality: string }
  | { status: 'empty' }
  | { status: 'not_configured' }
  | { status: 'refused'; code: string; httpStatus: number }
  | { status: 'unreachable' }
> {
  if (!input.chatId) {
    return { status: 'refused', code: 'missing_chat_id', httpStatus: 400 };
  }
  try {
    const result = await linqRequest({
      method: 'GET',
      path: `/chats/${encodeURIComponent(input.chatId)}/location`,
      fetch: input.fetch,
    });
    if (!result.ok) {
      return { status: 'refused', code: result.code, httpStatus: result.status };
    }
    const locality = localityFromLocationPayload(result.payload);
    return locality ? { status: 'locality', locality } : { status: 'empty' };
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unreachable' };
    }
    throw err;
  }
}

/** City name only. A street address on the feature is ignored and not returned. */
export function localityFromLocationPayload(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : payload;
  if (!isRecord(data) || !Array.isArray(data.features)) return null;
  for (const feature of data.features) {
    if (!isRecord(feature) || !isRecord(feature.properties)) continue;
    const locality = feature.properties.locality;
    if (typeof locality === 'string' && locality.trim()) return locality.trim();
  }
  return null;
}

/**
 * The intake-shaped transport for one iMessage turn, bound to the chat the
 * parent just texted. `mediaUrls` still throws: that argument is the welcome
 * vCard, which this leg does not know how to render, and dropping it would tell
 * the parent a card arrived. A public image URL goes through `sendLinqParts`.
 */
export function createLinqTextTransport(deps: {
  chatId: string | null;
  /** The inbound Linq message this turn is answering. Absent sends a plain bubble. */
  replyToMessageId?: string | null;
  /** VIL-475 — pick one seated handle for this body, or undefined. */
  mentionFor?: (text: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
}): ChannelTransport {
  return {
    async send(input) {
      if (input.mediaUrls) {
        throw new LinqSendError('media_unsupported', 400, true);
      }
      if (!deps.chatId) throw new LinqSendError('missing_chat_id', 400, true);
      const mention = deps.mentionFor ? await deps.mentionFor(input.body) : undefined;
      const sent = await sendLinqChatMessage({
        chatId: deps.chatId,
        text: input.body,
        decorations: input.decorations,
        replyTo: deps.replyToMessageId ? { messageId: deps.replyToMessageId } : undefined,
        ...(mention ? { mention } : {}),
        ...(input.sendKey && (input.keyAlways || oneLinqKeyPerMessage())
          ? { sendKey: input.sendKey }
          : {}),
        ...(input.keyMayBeTaken ? { keyMayBeTaken: true } : {}),
        fetch: deps.fetch,
      });
      return {
        providerMessageId: sent.providerMessageId,
        transport: 'imessage',
        chatId: deps.chatId,
      };
    },
    async requestLocation() {
      if (!deps.chatId) return { status: 'refused', code: 'missing_chat_id' };
      const result = await requestLinqLocation({ chatId: deps.chatId, fetch: deps.fetch });
      if (result.status === 'accepted') return { status: 'sent' };
      if (result.status === 'not_configured') return { status: 'not_configured' };
      if (result.status === 'unreachable') return { status: 'unreachable' };
      return { status: 'refused', code: result.code };
    },
  };
}

/**
 * VIL-476 · Can this handle receive iMessage right now?
 * POST /capability/check_imessage `{ address, from? }` → `{ available, selected_service }`.
 *
 * Linq rate-limits this endpoint (429 / 1007) to stop number enumeration, and capability
 * belongs to the device, not the number, so answers are cached for minutes, not days.
 * A rate limit, an outage, or a missing key is `unknown` — never `false` — and is not
 * cached, so a later turn can still ask. Dark (LINQ_VOICE_MEMOS_ENABLED unset) it never
 * fetches. The address is a cache key in memory only; it is never logged.
 *
 * https://docs.linqapp.com/channel/imessage/guides/chats/capability-checks/
 */
export const IMESSAGE_CAPABILITY_TTL_MS = 10 * 60_000;
const CAPABILITY_CACHE_MAX = 5_000;

export type LinqIMessageCapability =
  | { status: 'available'; selectedService: string | null; cached: boolean }
  | { status: 'not_available'; selectedService: string | null; cached: boolean }
  | {
      status: 'unknown';
      reason: 'dark' | 'not_configured' | 'rate_limited' | 'refused' | 'unreachable';
    };

const capabilityCache = new Map<
  string,
  { at: number; available: boolean; selectedService: string | null }
>();

/** Test seam: forget every cached answer. */
export function clearLinqCapabilityCacheForTest(): void {
  capabilityCache.clear();
}

/** Drop a cached answer — call on a `message.failed` that reads as a service mismatch. */
export function forgetLinqIMessageCapability(address: string): void {
  capabilityCache.delete(address.trim());
}

export async function checkLinqIMessageCapability(input: {
  address: string;
  fetch?: typeof fetch;
  now?: () => number;
}): Promise<LinqIMessageCapability> {
  if (!linqVoiceMemosEnabled()) return { status: 'unknown', reason: 'dark' };
  const address = input.address.trim();
  if (!address) throw new LinqSendError('invalid_address', 400, true);
  const now = (input.now ?? Date.now)();
  const hit = capabilityCache.get(address);
  if (hit && now - hit.at < IMESSAGE_CAPABILITY_TTL_MS) {
    return {
      status: hit.available ? 'available' : 'not_available',
      selectedService: hit.selectedService,
      cached: true,
    };
  }
  const from = linqFromE164();
  let result: LinqHttpResult;
  try {
    result = await linqRequest({
      method: 'POST',
      path: '/capability/check_imessage',
      body: { address, ...(from ? { from } : {}) },
      fetch: input.fetch,
    });
  } catch (err) {
    if (err instanceof LinqSendError && err.code === 'not_configured') {
      return { status: 'unknown', reason: 'not_configured' };
    }
    if (err instanceof LinqSendError && (err.code === 'timeout' || err.code === 'network')) {
      return { status: 'unknown', reason: 'unreachable' };
    }
    throw err;
  }
  if (result.status === 429 || result.code === LINQ_RATE_LIMIT_CODE) {
    return { status: 'unknown', reason: 'rate_limited' };
  }
  const payload = result.payload;
  if (!result.ok || !isRecord(payload) || typeof payload.available !== 'boolean') {
    return { status: 'unknown', reason: 'refused' };
  }
  const selectedService =
    typeof payload.selected_service === 'string' ? payload.selected_service : null;
  if (capabilityCache.size >= CAPABILITY_CACHE_MAX) {
    const oldest = capabilityCache.keys().next().value;
    if (oldest !== undefined) capabilityCache.delete(oldest);
  }
  capabilityCache.set(address, { at: now, available: payload.available, selectedService });
  return {
    status: payload.available ? 'available' : 'not_available',
    selectedService,
    cached: false,
  };
}

/**
 * VIL-476 · One native voice memo into an existing chat:
 * POST /chats/{chatId}/voicememo with exactly one of `voice_memo_url` (public https) or
 * `attachment_id`. It goes alone — Linq will not combine it with other parts. On RCS/SMS
 * Linq delivers the same audio as a plain attachment. Hale's AI decides whether a memo
 * is the right reply; this is only the wire. Dark, it refuses before any fetch.
 *
 * https://docs.linqapp.com/channel/imessage/guides/messaging/voice-memos/
 */
export async function sendLinqVoiceMemo(input: {
  chatId: string;
  audio: { url: string } | { attachmentId: string };
  fetch?: typeof fetch;
}): Promise<{ providerMessageId: string | null }> {
  if (!linqVoiceMemosEnabled()) throw new LinqSendError('voice_memos_dark', 0, true);
  if (!input.chatId) throw new LinqSendError('missing_chat_id', 0, true);
  let body: Record<string, string>;
  if ('url' in input.audio) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(input.audio.url);
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new LinqSendError('invalid_voice_memo', 400, true);
    }
    body = { voice_memo_url: parsed.toString() };
  } else {
    if (!input.audio.attachmentId) throw new LinqSendError('invalid_voice_memo', 400, true);
    body = { attachment_id: input.audio.attachmentId };
  }
  const result = await linqRequest({
    method: 'POST',
    path: `/chats/${encodeURIComponent(input.chatId)}/voicememo`,
    body,
    fetch: input.fetch,
  });
  if (!result.ok) {
    throw new LinqSendError(result.code, result.status, result.permanent, result.retryAfterMs);
  }
  return { providerMessageId: readLinqMessageId(result.payload) };
}

/**
 * VIL-495 · Pre-upload Hale's own audio so a voice memo can name it by `attachment_id`
 * instead of a public URL Hale would have to host:
 * POST /attachments `{ filename, content_type, size_bytes }` → `{ attachment_id,
 * upload_url, required_headers }`, then PUT the raw bytes to `upload_url` with exactly
 * those headers. Dark, it refuses before any fetch. The presigned URL is never logged.
 *
 * https://docs.linqapp.com/channel/imessage/guides/messaging/attachments/
 */
export async function uploadLinqAttachment(input: {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  fetch?: typeof fetch;
}): Promise<{ attachmentId: string }> {
  if (!linqVoiceMemosEnabled()) throw new LinqSendError('voice_memos_dark', 0, true);
  return putLinqAttachment(input);
}

/**
 * The upload itself, ungated: `uploadLinqAttachment` holds the voice-memo gate, and the
 * one-to-one receipt image (VIL-715) has its own flag. Private bytes, a private id: no
 * public URL is ever made for them.
 */
async function putLinqAttachment(input: {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  fetch?: typeof fetch;
}): Promise<{ attachmentId: string }> {
  if (input.bytes.byteLength === 0) throw new LinqSendError('empty_attachment', 0, true);
  const result = await linqRequest({
    method: 'POST',
    path: '/attachments',
    body: {
      filename: input.filename,
      content_type: input.contentType,
      size_bytes: input.bytes.byteLength,
    },
    fetch: input.fetch,
  });
  if (!result.ok) {
    throw new LinqSendError(result.code, result.status, result.permanent, result.retryAfterMs);
  }
  const payload = result.payload;
  const attachmentId =
    isRecord(payload) && typeof payload.attachment_id === 'string' ? payload.attachment_id : '';
  const uploadUrl =
    isRecord(payload) && typeof payload.upload_url === 'string' ? payload.upload_url : '';
  if (!attachmentId || !uploadUrl.startsWith('https://')) {
    throw new LinqSendError('upload_malformed', result.status, true);
  }
  const headers: Record<string, string> = {};
  if (isRecord(payload) && isRecord(payload.required_headers)) {
    for (const [name, value] of Object.entries(payload.required_headers)) {
      if (typeof value === 'string') headers[name] = value;
    }
  }
  // The one fetch outside linqRequest: the presigned PUT, reached only after the POST
  // above passed linqRequest's capture gate (preview-capture-every-door.test.ts).
  const putFetch = input.fetch ?? globalThis.fetch;
  let put: Response;
  try {
    put = await putFetch(uploadUrl, {
      method: 'PUT',
      headers,
      body: input.bytes as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new LinqSendError(timedOut ? 'timeout' : 'network', 0, false);
  }
  if (!put.ok) throw new LinqSendError(`upload_http_${put.status}`, put.status, put.status < 500);
  return { attachmentId };
}
