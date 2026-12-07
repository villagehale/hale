/** The founder's send kill-switch: the loop composes but never sends until this is
 * explicitly 'true'. The operator pause (PROACTIVE_SENDS_PAUSED) holds it too, so a
 * reminder job already queued for the drain does not leave while sends are paused. */
import { isEnabled } from '@hale/flags';
import { proactiveSendsPaused } from '~/lib/channel/proactive/flag';

export function loopSendEnabled(): boolean {
  return isEnabled('loop-send') && !proactiveSendsPaused();
}
