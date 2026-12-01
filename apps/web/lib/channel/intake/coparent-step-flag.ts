import { addCommandNoColdTextEnabled } from '~/lib/channel/caregiver/add-them-yourself';
import { linqGroupOnboardingV2Enabled } from '~/lib/channel/linq/config';

/**
 * The co-parent step while ADD_COMMAND_NO_COLD_TEXT_ENABLED is on. Hale opens no group
 * with someone who is not in the family yet and texts nobody first, so the step offers
 * only the join link, which the parent finishes themselves.
 */
export function coparentStepOffersLink(): boolean {
  return linqGroupOnboardingV2Enabled() && addCommandNoColdTextEnabled();
}
