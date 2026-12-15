/**
 * A 1:1 iMessage whose Apple ID is an email. The address is the parent key.
 * It is not the Resend email channel, and it is not a phone.
 */

import { normalizePhoneE164 } from '~/lib/channels/phone';

export function canonicalImessageEmail(handle: string): string | null {
  const trimmed = handle.trim();
  if (trimmed.length === 0 || trimmed.length > 320 || /\s/.test(trimmed)) return null;
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@') || at === trimmed.length - 1) return null;
  return trimmed.toLowerCase();
}

/** The intake key for a chat Linq called a 1:1 iMessage from an email handle. */
export function imessageEmailParentKey(inbound: {
  from: string;
  transport?: string;
  isGroup?: boolean;
  chatId?: string;
}): string | null {
  if (inbound.transport !== 'imessage' || inbound.isGroup !== false || !inbound.chatId) return null;
  return canonicalImessageEmail(inbound.from);
}

/**
 * A phone a send may dial, or the chat-addressed receipt token. Pass the
 * inbound sender. The stored parent key is not a number, and an email must
 * not be handed to a phone transport.
 */
export function dialableOrUnaddressed(from: string): string {
  return normalizePhoneE164(from) ?? 'unaddressed';
}
