import { checkoutNeedsTapEnabled } from '~/lib/billing/checkout-tap';
import { EARLY_TAP_SCRIPT } from '~/lib/billing/early-tap';

/** A tap before hydration. Following the link itself never opens Checkout. */
export function EarlyTapScript() {
  if (!checkoutNeedsTapEnabled()) return null;
  // biome-ignore lint/security/noDangerouslySetInnerHtml: a visitor can tap before any script file has loaded.
  return <script dangerouslySetInnerHTML={{ __html: EARLY_TAP_SCRIPT }} />;
}
