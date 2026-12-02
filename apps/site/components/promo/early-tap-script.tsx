import { checkoutNeedsTapEnabled } from '~/lib/billing/checkout-tap';
import { EARLY_TAP_SCRIPT } from '~/lib/billing/early-tap';

/** Only while a sale button needs a tap. Without that flag, following its link is the checkout. */
export function EarlyTapScript() {
  if (!checkoutNeedsTapEnabled()) return null;
  // biome-ignore lint/security/noDangerouslySetInnerHtml: a visitor can tap before any script file has loaded.
  return <script dangerouslySetInnerHTML={{ __html: EARLY_TAP_SCRIPT }} />;
}
