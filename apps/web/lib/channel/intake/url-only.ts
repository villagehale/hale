/**
 * A bubble whose entire text is one link. It is not an opt-out.
 *
 * The shape is the shared link check. A hand-written scheme here would be a second
 * copy, and the guard that owns that check would reject it.
 */

import { hasLinkShape } from '~/lib/format/link-shape';

export function urlOnlyBubble(text: string): boolean {
  const body = text.trim();
  if (body.length === 0 || /\s/u.test(body)) return false;
  return hasLinkShape(body);
}
