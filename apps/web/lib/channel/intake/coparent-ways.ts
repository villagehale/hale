import type { Database } from '@hale/db';
import { familyHasCoParent } from '~/lib/channel/caregiver/invites';
import { coparentStepOffersLink } from './coparent-step-flag';
import { COPARENT_LINK, joinPageReachable } from './coparent-way-facts';
import { householdGroupClaimed } from './household-group';
import type { FirstTouchGiven } from './session';

/**
 * The link seats whoever texts through it in this family, so it needs an empty co-parent
 * seat, and a 1:1 pipe that carries a link (a new chat drops it).
 */
export async function coparentLinkOpen(
  database: Database,
  args: { familyId: string; linkCanGo: boolean },
): Promise<boolean> {
  return (
    args.linkCanGo && joinPageReachable() && !(await familyHasCoParent(database, args.familyId))
  );
}

/** {@link coparentLinkOpen} for the onboarding step. Null while the step is not held to it. */
export async function coparentLinkAtStep(
  database: Database,
  args: { familyId: string; linkCanGo: boolean },
): Promise<boolean | null> {
  return coparentStepOffersLink() ? coparentLinkOpen(database, args) : null;
}

/** The link is closed, or the family has its group, so the step is not asked. */
export async function coparentStepMoot(
  database: Database,
  familyId: string,
  link: boolean | null,
): Promise<boolean> {
  if (link === null) return false;
  return !link || (await householdGroupClaimed(database, familyId));
}

/**
 * Whether the step has its answer. While it offers only the link, a group is not one: a
 * yes to a group from before seats nobody, so the step is still open.
 */
export function coparentAnswered(given: FirstTouchGiven | null): boolean {
  if (coparentStepOffersLink() && given?.coparentGroup === true) {
    return given.coparentGroupMode === 'link';
  }
  return given?.coparentGroup != null;
}

/** The co-parent step's join data as the model reads it. Code places the line named here. */
export function coparentJoinFact(page: 'follows' | 'on_pick' | null) {
  if (page === null) return { how: COPARENT_LINK.how };
  const where = page === 'follows' ? 'this reply' : 'the reply when coparentGroupMode is link';
  return { how: COPARENT_LINK.how, below: `${COPARENT_LINK.line}, on its own line under ${where}` };
}
