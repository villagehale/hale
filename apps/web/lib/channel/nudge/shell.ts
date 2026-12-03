/**
 * The envelope every proactive nudge is stamped with, regardless of which class wrote it.
 *
 * Its own module so a sender and a reader of a nudge's template key share one string
 * without importing the voice writer.
 */

/**
 * The `channel_messages.template_key` a proactive nudge of this kind is stamped with.
 *
 * Here rather than inline at the send site because a nudge kind whose OWN ask has to be
 * recognised later (VIL-360's weekday-care question) is read back by a ledger query,
 * and a sender and a reader holding two copies of one string is how a question quietly
 * stops being answerable.
 */
export function proactiveNudgeTemplateKey(kind: string): string {
  return `proactive_nudge:${kind}`;
}
