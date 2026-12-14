/**
 * Parent-facing lines for a partnership booking (VIL-397).
 *
 * The booked line may leave only when the connector confirmed. The failed
 * line names that nothing was signed up. The model writes both, in the
 * parent's language. Nothing here is imported by the runner: the send path
 * keeps the earlier locked completed line until a caller passes a confirmation.
 * Flags stay off.
 */
import type { ReplyLanguage } from '~/lib/channel/language';
import { speak } from '~/lib/channel/spoken-line';

/** Booked copy leaves only with a connector confirmation and a reference. */
export async function partnershipBookedLine(input: {
  language: ReplyLanguage | null;
  session: string;
  provider: string;
  ref: string;
  confirmed: boolean;
  parentWords?: string;
}): Promise<{ body: string | null; mayLeave: boolean }> {
  if (
    !input.confirmed ||
    input.ref.trim().length === 0 ||
    input.session.trim().length === 0 ||
    input.provider.trim().length === 0
  ) {
    return { body: null, mayLeave: false };
  }
  const words = input.parentWords?.trim() ?? '';
  const body = await speak({
    purpose: 'partnership_booked',
    language: input.language,
    ...(words.length > 0 ? { parentWords: words } : {}),
    facts: { session: input.session, provider: input.provider, ref: input.ref },
    verbatim: [input.ref],
  });
  const mayLeave = Boolean(body?.includes(input.ref)) && !body?.includes('{');
  return { body, mayLeave };
}

export async function partnershipFailedLine(input: {
  language: ReplyLanguage | null;
  session: string;
  provider: string;
  link: string;
  parentWords?: string;
}): Promise<{ body: string | null; mayLeave: boolean }> {
  if (input.link.trim().length === 0) return { body: null, mayLeave: false };
  const words = input.parentWords?.trim() ?? '';
  const body = await speak({
    purpose: 'partnership_failed',
    language: input.language,
    ...(words.length > 0 ? { parentWords: words } : {}),
    facts: { session: input.session, provider: input.provider, link: input.link },
    verbatim: [input.link],
  });
  const mayLeave = Boolean(body?.includes(input.link)) && !body?.includes('{');
  return { body, mayLeave };
}
