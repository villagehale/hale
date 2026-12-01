import { appBaseUrl } from '~/lib/cron/email-compliance';
import { interestPassportEnabled } from '~/lib/passport/flag';

/**
 * The one way the other parent gets in that Hale can stand behind without texting anyone
 * first: the join link on the parent's Family page. Adding Hale to a group seats nobody
 * (linq/roster-seat.ts).
 */
export const COPARENT_LINK = {
  how: 'the parent opens their Family page, makes the join link there and sends it to the other parent. The other parent texts Hale through that link and joins this family.',
  line: 'the Family page',
};

/** The parent's own page where the join link is made. Signed in; it carries no token. */
export function familyPageUrl(): string {
  return `${appBaseUrl()}/family`;
}

/** The passport screen replaces the page that makes the join link. */
export function joinPageReachable(): boolean {
  return !interestPassportEnabled();
}
