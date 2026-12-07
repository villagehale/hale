import { coachPathCanaryEnabled } from './coach-path';
import { CANARY_CHAT_ID_PREFIX, CANARY_PHONE_E164 } from './config';

/**
 * Which Linq calls belong to a coach-path probe.
 *
 * The cron and the prod gate post a chat id that starts with `canary-` and a
 * provider message id that starts with one of the two sid prefixes, from the
 * synthetic probe number. None of those exist at Linq, so a send, a typing
 * call, or a mark-read comes back 1005 and the turn records no reply. The
 * markers are the chat id, the message id, and the address fields (`to`,
 * `address`, `phone_number`). Message text is not a marker: a parent who
 * quotes the probe number still sends.
 *
 * Off unless `COACH_PATH_CANARY_ENABLED` is exactly true. A real chat is
 * never held.
 */

/** Marks a `channel_messages` row as the ten-minute cron's own. */
export const CANARY_SID_PREFIX = 'hale-canary-';

/** Marks a `channel_messages` row as one prod-text-gate turn. */
export const PROD_GATE_SID_PREFIX = 'hale-prod-gate-';

const ADDRESS_KEYS = ['to', 'address', 'phone_number'] as const;

function isCanaryChatId(id: string): boolean {
  return id.startsWith(CANARY_CHAT_ID_PREFIX);
}

function isCanaryProviderMessageId(id: string): boolean {
  return id.startsWith(CANARY_SID_PREFIX) || id.startsWith(PROD_GATE_SID_PREFIX);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The first path segment under `root` (`/chats/`, `/messages/`), query stripped. */
function pathSegment(path: string, root: string): string | null {
  if (!path.startsWith(root)) return null;
  const segment = path.slice(root.length).split(/[/?]/)[0];
  if (!segment) return null;
  return decodeSegment(segment);
}

function mentionsProbePhone(value: unknown): boolean {
  if (typeof value === 'string') return value === CANARY_PHONE_E164;
  if (Array.isArray(value)) return value.some(mentionsProbePhone);
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return (
      mentionsProbePhone(record.phone) ||
      mentionsProbePhone(record.phone_number) ||
      mentionsProbePhone(record.address) ||
      mentionsProbePhone(record.handle)
    );
  }
  return false;
}

function pathTargetsProbe(path: string): boolean {
  const chatId = pathSegment(path, '/chats/');
  if (chatId && isCanaryChatId(chatId)) return true;
  const messageId = pathSegment(path, '/messages/');
  if (messageId && isCanaryProviderMessageId(messageId)) return true;
  const query = path.split('?')[1];
  if (!query) return false;
  const params = new URLSearchParams(query);
  for (const key of ADDRESS_KEYS) {
    for (const value of params.getAll(key)) {
      if (value === CANARY_PHONE_E164) return true;
    }
  }
  return false;
}

function bodyTargetsProbe(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  return ADDRESS_KEYS.some((key) => mentionsProbePhone(record[key]));
}

/**
 * True when this partner call is about a probe chat, a probe message, or the
 * probe number. False while the coach-path flag is off.
 */
export function linqRequestTargetsCanaryProbe(input: { path: string; body?: unknown }): boolean {
  if (!coachPathCanaryEnabled()) return false;
  return pathTargetsProbe(input.path) || bodyTargetsProbe(input.body);
}

/**
 * True when a reply on this route must not be handed to Linq and must not be
 * written as a parent outbound. The same markers as {@link linqRequestTargetsCanaryProbe}.
 */
export function canaryProbeHoldsSend(route: {
  to?: string;
  chatId?: string | null;
}): boolean {
  if (!coachPathCanaryEnabled()) return false;
  if (route.chatId && isCanaryChatId(route.chatId)) return true;
  return route.to === CANARY_PHONE_E164;
}

/**
 * The deployment that must claim this prod-text-gate turn.
 *
 * The gate posts to the candidate's own URL, so the webhook and the intake
 * that follows it run where `VERCEL_DEPLOYMENT_ID` is that candidate. The
 * hourly canary (`hale-canary-`) and a parent's message id are not tagged:
 * any deployment may claim those. A gate id with no deployment id is left
 * untagged, and the gate then fails the way it does when nobody answers.
 */
export function gateDeploymentIdFor(providerMessageId: string | null | undefined): string | null {
  if (
    typeof providerMessageId !== 'string' ||
    !providerMessageId.startsWith(PROD_GATE_SID_PREFIX)
  ) {
    return null;
  }
  const id = process.env.VERCEL_DEPLOYMENT_ID?.trim() ?? '';
  return id.length > 0 ? id : null;
}

/** A prod-gate message on a process that cannot name its deployment. */
export function gateDeploymentUnset(providerMessageId: string | null | undefined): boolean {
  return (
    typeof providerMessageId === 'string' &&
    providerMessageId.startsWith(PROD_GATE_SID_PREFIX) &&
    gateDeploymentIdFor(providerMessageId) === null
  );
}

/** The job-data field, or nothing. Omitted rather than stored as an empty string,
 * so a parent's payload stays byte-for-byte what it is today. */
export function gateDeploymentField(
  providerMessageId: string | null | undefined,
): { gate_deployment_id: string } | Record<string, never> {
  const id = gateDeploymentIdFor(providerMessageId);
  return id ? { gate_deployment_id: id } : {};
}
