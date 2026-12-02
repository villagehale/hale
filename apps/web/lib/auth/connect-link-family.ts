import { isEnabled } from '@hale/flags';

/**
 * With CONNECT_LINK_FAMILY_ENABLED on, a texted connect link connects the family it was
 * minted for, for a parent of that family, and only after the code texted to that parent's
 * own number was typed for it. What Google then grants waits for that parent's own yes in
 * their 1:1 thread (integrations/held-connect.ts). Off wherever CONNECT_LINK_CODE_ENABLED is.
 */
export function connectLinkFamilyEnabled(): boolean {
  return isEnabled('connect-link-family') && isEnabled('connect-link-code');
}
