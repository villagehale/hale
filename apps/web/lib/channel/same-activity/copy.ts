import { safeGivenName } from '~/lib/channel/identity/parent-call-name';
import type { ReplyLanguage } from '~/lib/channel/language';
import { speak } from '~/lib/channel/spoken-line';

const BANNED_SEND = /reply stop|stop to opt out|\bunsubscribe\b/i;
const LABEL_MAX = 80;

/** A parent-facing activity name. Never the opaque key, an address, or a slot. */
export function sameActivityLabel(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const label = raw.trim();
  if (label.length < 1 || label.length > LABEL_MAX) return null;
  if (/[\r\n@{}|]/.test(label)) return null;
  return label;
}

/** The other parent's given name, first token only, or null when it is not speakable. */
export function sameActivityFirstName(raw: string | null | undefined): string | null {
  const safe = safeGivenName(raw);
  if (!safe) return null;
  const first = safe.split(' ')[0];
  if (!first || /[\r\n@{}|]/.test(first)) return null;
  return first;
}

/**
 * A model line may leave when it is one bubble, names no opt-out, and has no
 * unfilled slot. The six locked en/fr sentences are gone: the model writes this.
 */
export function sameActivityCopyMayLeave(text: string): boolean {
  if (text.includes('TODO-Design') || text.includes('\n') || BANNED_SEND.test(text)) return false;
  if (text.includes('{activity}') || text.includes('{firstName}')) return false;
  return text.trim().length > 0;
}

export interface SameActivityReply {
  text: string;
  mayLeave: boolean;
  language: ReplyLanguage | null;
}

export async function renderSameActivityReply(
  status: 'not_opted_in' | 'unread' | 'waiting' | 'mutual',
  options: {
    language?: ReplyLanguage | null;
    activity?: string;
    firstName?: string;
    parentWords?: string;
  } = {},
): Promise<SameActivityReply> {
  const language = options.language ?? null;
  const words = options.parentWords?.trim() ?? '';
  const parentWords = words.length > 0 ? { parentWords: words } : {};
  if (status === 'waiting') {
    const text = await speak({ purpose: 'same_activity_waiting', language, ...parentWords });
    return {
      text: text ?? '',
      mayLeave: text !== null && sameActivityCopyMayLeave(text),
      language,
    };
  }
  if (status === 'mutual') {
    const firstName = sameActivityFirstName(options.firstName);
    if (!firstName) return { text: '', mayLeave: false, language };
    const text = await speak({
      purpose: 'same_activity_confirmation',
      language,
      facts: { firstName },
      ...parentWords,
    });
    return {
      text: text ?? '',
      mayLeave: text !== null && sameActivityCopyMayLeave(text),
      language,
    };
  }
  const activity = sameActivityLabel(options.activity);
  if (!activity) return { text: '', mayLeave: false, language };
  const text = await speak({
    purpose: 'same_activity_offer',
    language,
    facts: { activity },
    ...parentWords,
  });
  return {
    text: text ?? '',
    mayLeave: text !== null && sameActivityCopyMayLeave(text),
    language,
  };
}

/**
 * No transport is injected, so a line still does not leave. The skip is named
 * (rule #11). A decline is not this function: it has no text.
 */
export function deliverSameActivityReply(_text: string): {
  sent: false;
  skipped: 'not_configured';
} {
  return { sent: false, skipped: 'not_configured' };
}

/** A no is recorded for this household and is not a message to anyone else. */
export function sameActivityDeclineToOtherSide(): { sent: false; skipped: 'decline' } {
  return { sent: false, skipped: 'decline' };
}
