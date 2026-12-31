import { isEnabled } from '@hale/flags';

/**
 * Jan 1 marketing redesign. Default off. Read only through @hale/flags so
 * production stays on the current site until SITE_JAN1_REDESIGN_ENABLED is
 * exactly `true`.
 */
export function siteJan1RedesignEnabled(): boolean {
  return isEnabled('site-jan1-redesign');
}
