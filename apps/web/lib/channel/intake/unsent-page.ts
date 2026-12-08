import { hashFamilyIdForEvents } from '@hale/flags';
import { CANARY_PHONE_E164 } from '~/lib/channel/canary/config';
import { CANARY_SID_PREFIX, PROD_GATE_SID_PREFIX } from '~/lib/channel/canary/probe';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import type { FriendFallback, FriendStep } from './friend-voice';

/**
 * What #ops may be told about an unsent onboarding reply. The phone never
 * rides here. A family hash and a short session id are enough to find the row.
 */
export interface UnsentPageTrace {
  sessionId?: string | null;
  familyId?: string | null;
  /** Used only to classify traffic. Never written into the page. */
  phoneE164?: string | null;
  providerMessageId?: string | null;
}

export type IntakePageTraffic = 'live' | 'canary' | 'text-gate' | 'probe';

/**
 * Prod text-gate, the canary number, and the +1437555 eval range. Text-gate
 * wins when the provider id says so, then the canary number, then any other
 * synthetic probe. Everything else is a real family.
 */
export function intakePageTraffic(trace?: UnsentPageTrace | null): IntakePageTraffic {
  const id = trace?.providerMessageId ?? '';
  if (id.startsWith(PROD_GATE_SID_PREFIX)) return 'text-gate';
  const phone = trace?.phoneE164 ?? '';
  if (id.startsWith(CANARY_SID_PREFIX) || phone === CANARY_PHONE_E164) return 'canary';
  if (phone && isSyntheticProbeNumber(phone)) return 'probe';
  return 'live';
}

/** Step, reason, and a trace. Parent words and the phone stay out. */
export function unsentPageText(
  step: FriendStep,
  reason: FriendFallback,
  trace?: UnsentPageTrace | null,
): string {
  const parts = [`onboarding friend voice unsent step=${step} reason=${reason}`];
  if (trace?.familyId) {
    const hash = hashFamilyIdForEvents(trace.familyId);
    if (hash) parts.push(`family=${hash}`);
  }
  if (trace?.sessionId) {
    const short = trace.sessionId.replace(/-/g, '').slice(0, 8);
    if (short) parts.push(`session=${short}`);
  }
  return parts.join(' ');
}
