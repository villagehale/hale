import {
  type ConnectLinkRefusal,
  channelSigninTokenBelongsToUser,
  consumeChannelSigninTokenById,
  resolveConnectLink,
} from '~/lib/auth/channel-signin';
import type { db } from '~/lib/db';
import type { ConnectState } from '~/lib/integrations/connect-state';

/**
 * Shared by the two consent doors a texted link can open: one connector's
 * (api/integrations/[provider]/connect) and VIL-721's one link for Gmail and the
 * calendar together (api/integrations/google/connect). Moved here unchanged from the
 * first, because a route file may export only its handlers.
 */
const SIGNIN_TOKEN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Redeem tap carried the token id so consent can burn that link and not its
 * sibling. A miss is named and the consent still starts: an unreadable id must
 * not trap the parent on a page that already signed them in.
 */
export async function adoptSigninToken(
  database: ReturnType<typeof db>,
  input: { familyId: string; userId: string; provider: string; link: string | null },
): Promise<string | undefined> {
  if (!input.link || !SIGNIN_TOKEN_ID.test(input.link)) return undefined;
  try {
    const owned = await channelSigninTokenBelongsToUser(database, {
      tokenId: input.link,
      userId: input.userId,
    });
    if (!owned) {
      console.info(
        { familyId: input.familyId, provider: input.provider },
        'connector consent: sign-in token not attached',
      );
      return undefined;
    }
    return input.link;
  } catch (err) {
    console.info(
      {
        familyId: input.familyId,
        provider: input.provider,
        code: err instanceof Error ? err.name : 'unknown',
      },
      'connector consent: sign-in token unread',
    );
    return undefined;
  }
}

/**
 * CONNECT_LINK_FAMILY_ENABLED, at the consent door: the link this consent is for, and the
 * family it was minted for. Null is refused and named, and the door starts no consent.
 */
export async function confirmedConnectLink(
  database: ReturnType<typeof db>,
  input: { userId: string; provider: string; link: string | null },
): Promise<{ tokenId: string; familyId: string } | null> {
  const { link } = input;
  let refused: ConnectLinkRefusal | 'no_link' = 'no_link';
  if (link && SIGNIN_TOKEN_ID.test(link)) {
    const resolved = await resolveConnectLink(database, { tokenId: link, userId: input.userId });
    if (resolved.ok) return { tokenId: link, familyId: resolved.familyId };
    refused = resolved.reason;
  }
  console.info({ provider: input.provider, refused }, 'connector consent: refused at the door');
  return null;
}

/**
 * CONNECT_LINK_FAMILY_ENABLED, at the callback and before anything is exchanged, stored or
 * texted: the completer is the parent the link names, the family is still the link's, the
 * code was typed, and the link is spent here, once. A second return on it finds it spent.
 */
export async function spendConfirmedConnectLink(
  database: ReturnType<typeof db>,
  bound: ConnectState,
  sessionUserId: string | null,
): Promise<boolean> {
  const refuse = (refused: string) => {
    console.info(
      { familyId: bound.familyId, provider: bound.provider, refused },
      'connector consent: refused at the callback - nothing exchanged',
    );
    return false;
  };
  if (sessionUserId !== bound.userId) return refuse('wrong_completer');
  if (!bound.channelSigninTokenId) return refuse('no_link');
  const link = { tokenId: bound.channelSigninTokenId, userId: bound.userId, ignoreExpiry: true };
  const resolved = await resolveConnectLink(database, link);
  if (!resolved.ok) return refuse(resolved.reason);
  if (resolved.familyId !== bound.familyId) return refuse('other_family');
  const spent = await consumeChannelSigninTokenById(database, {
    ...link,
    familyId: resolved.familyId,
  });
  return spent.ok || refuse(spent.reason);
}
