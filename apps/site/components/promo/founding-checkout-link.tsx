import { checkoutNeedsTapEnabled } from '~/lib/billing/checkout-tap';
import { FoundingCheckoutButton, type FoundingCheckoutLinkProps } from './founding-checkout-button';

export {
  pricingCheckoutPath,
  pricingCheckoutQuery,
  pricingCheckoutTarget,
} from './founding-checkout-button';

/** Server half of the sale button: the flag is read per request, and the browser gets the answer. */
export function FoundingCheckoutLink(props: FoundingCheckoutLinkProps) {
  return <FoundingCheckoutButton {...props} needsTap={checkoutNeedsTapEnabled()} />;
}
