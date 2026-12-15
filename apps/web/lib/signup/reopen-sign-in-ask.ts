import { type Database, schema } from '@hale/db';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { signupProviderHost } from './consent';
import { authorizedSignupEnabled } from './flag';

/** How long a sign-in ask stays answerable by the parent's yes. */
const SIGN_IN_ASK_WINDOW_MS = 24 * 60 * 60 * 1000;

const BARE_YES = new Set([
  'yes',
  'yes please',
  'yep',
  'yeah',
  'yup',
  'ok',
  'okay',
  'sure',
  'go ahead',
  'oui',
  'oui merci',
  'd accord',
  'vas y',
  'allez y',
]);

/** A bare yes, the reply the sign-in step asks for ("then reply yes and I'll continue"). */
export function isBareYes(body: string | null | undefined): boolean {
  if (typeof body !== 'string') return false;
  const text = body
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return BARE_YES.has(text);
}

/**
 * The first text with an enroll link stops at the sign-in step when this parent has no
 * saved login, and that run closes its offer as handed_back. The reply tells the parent to
 * sign in and reply yes. A handed_back offer is no live ask, so the yes fell through to
 * onboarding ("Which city are you in?").
 *
 * When the parent answers with a bare yes after saving that login, put the offer back to
 * pending, so the yes reaches the signup handler like any other yes to an offer. Only an
 * offer whose sign-in link this parent used counts, and only while nothing else of theirs
 * is pending. A saved login for that host, by this parent, is what counts: the login
 * page consumes the link, but the credential row is what the run signs in with.
 * Generic: any provider host, any family still in intake or past it.
 */
export async function reopenSignInAskOnYes(
  database: Database,
  input: { familyId: string; parentUserId: string; body: string | null | undefined; now: Date },
): Promise<string | null> {
  if (!isBareYes(input.body)) return null;
  if (!authorizedSignupEnabled(input.familyId)) return null;
  const offers = schema.authorizedSignupOffers;
  const links = schema.providerLoginLinks;
  const creds = schema.providerSignupCredentials;
  const since = new Date(input.now.getTime() - SIGN_IN_ASK_WINDOW_MS);

  const mine = await database
    .select({
      id: offers.id,
      status: offers.status,
      registrationUrl: offers.registrationUrl,
      updatedAt: offers.updatedAt,
    })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.familyId),
        eq(offers.parentUserId, input.parentUserId),
        inArray(offers.status, ['pending', 'submitting', 'handed_back']),
      ),
    )
    .orderBy(desc(offers.updatedAt))
    .limit(20);
  if (mine.some((row) => row.status === 'pending' || row.status === 'submitting')) return null;

  for (const offer of mine) {
    if (offer.status !== 'handed_back' || offer.updatedAt < since) continue;
    const [link] = await database
      .select({ host: links.providerHost, consumedAt: links.consumedAt, purpose: links.purpose })
      .from(links)
      .where(
        and(
          eq(links.familyId, input.familyId),
          eq(links.parentUserId, input.parentUserId),
          eq(links.offerId, offer.id),
        ),
      )
      .orderBy(desc(links.createdAt))
      .limit(1);
    if (!link) continue;
    const kind = (link.purpose as { kind?: unknown } | null)?.kind;
    if (kind !== 'login_ask') continue;
    const host = signupProviderHost(link.host);
    const [saved] = await database
      .select({ id: creds.id })
      .from(creds)
      .where(
        and(
          eq(creds.familyId, input.familyId),
          eq(creds.parentUserId, input.parentUserId),
          eq(creds.providerHost, host),
          isNull(creds.staleAt),
        ),
      )
      .limit(1);
    if (!saved) continue;
    const reopened = await database
      .update(offers)
      .set({ status: 'pending', updatedAt: input.now })
      .where(
        and(
          eq(offers.id, offer.id),
          eq(offers.familyId, input.familyId),
          eq(offers.status, 'handed_back'),
        ),
      )
      .returning({ id: offers.id });
    return reopened[0]?.id ?? null;
  }
  return null;
}
