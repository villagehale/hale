/**
 * The takeover link (VIL-718). Off unless TAKEOVER_LINK_ENABLED is exactly `true`: `true\n`
 * (a piped `echo` into `vercel env add`), `TRUE`, `1` and `on` stay off.
 *
 * On, a run that stops at a step only the parent can do keeps its browser for them. Off,
 * every one of those stops ends the run as before. It turns nothing else on. It is not lit
 * before VIL-718's link is on main: until then the parent gets the browser's own live view.
 */
import { isEnabled } from '@hale/flags';

export const TAKEOVER_LINK_ENABLED_ENV = 'TAKEOVER_LINK_ENABLED';

export function takeoverLinkEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('takeover-link', undefined, env);
}
