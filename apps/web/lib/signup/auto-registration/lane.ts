import type { Database } from '@hale/db';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import type { RegistrationPageFetch } from '~/lib/registration/page';

import { deliverSignupBubbles } from '../deliver-bubbles';
import { type AddressClassifier, addressFieldsFrom, addressFit, readPageControls } from './address';
import { autoRegistrationEnabled } from './flag';
import { pageStepLabels, readRegistrationPage } from './page-read';
import { detectPlatform } from './platforms';
import type { DetectedPlatform, ParentAddress } from './types';
import {
  type WalkthroughFacts,
  type WalkthroughWriter,
  walkthroughReplies,
  walkthroughShapeViolations,
} from './walkthrough';

export type RegistrationLane =
  | { kind: 'current' }
  | {
      kind: 'auto';
      platform: DetectedPlatform;
      url: string;
      steps: string[];
      streetRequired: boolean;
      /** The page just read. Used to see which fields to fill. Not logged. */
      html: string;
    }
  | {
      kind: 'walkthrough';
      platform: DetectedPlatform;
      url: string;
      handoff: 'link_follows' | 'address';
      steps: string[];
    }
  | { kind: 'unread'; reason: string };

export type WalkthroughPrepared =
  | { action: 'continue' }
  | { action: 'unread' }
  | { action: 'unwritten' }
  | { action: 'ready'; replies: string[] };

/**
 * Flag off: today's path, and the page is not fetched. On: any platform,
 * including one Hale does not name, is filled when the page's country and
 * region fit. A required street is not a handoff. A page that was not read
 * stays unread.
 */
export async function decideRegistrationLane(input: {
  env: Record<string, string | undefined>;
  url: string;
  profile: ParentAddress;
  fetchPage: (url: string) => Promise<RegistrationPageFetch>;
  /**
   * Labels the page's controls. Absent, or a null read, hands the page back:
   * the lane does not guess which fields are the address.
   */
  classify?: AddressClassifier;
}): Promise<RegistrationLane> {
  if (!autoRegistrationEnabled(input.env)) return { kind: 'current' };
  const read = await readRegistrationPage(input.url, input.fetchPage);
  if (read.status === 'unread') return { kind: 'unread', reason: read.reason };
  const platform = detectPlatform(read.url, read.html);
  const controls = readPageControls(read.html);
  let addressBlocks = false;
  let streetRequired = false;
  if (controls.length > 0) {
    const labels = input.classify ? await input.classify(controls) : null;
    const readAddress = labels ? addressFieldsFrom(controls, labels) : null;
    if (!readAddress?.complete) addressBlocks = true;
    else {
      const fit = addressFit(readAddress.fields, input.profile);
      addressBlocks = fit === 'mismatch' || fit === 'incomplete';
      streetRequired = readAddress.streetRequired;
    }
  }
  if (addressBlocks) {
    return {
      kind: 'walkthrough',
      platform,
      url: read.url,
      handoff: 'address',
      steps: pageStepLabels(read.html),
    };
  }
  return {
    kind: 'auto',
    platform,
    url: read.url,
    steps: pageStepLabels(read.html),
    streetRequired,
    html: read.html,
  };
}

/**
 * Turns a lane into bubbles, or a named miss. `write` is the model when the
 * caller does not inject one. An injection here tests the link and the miss,
 * not the model's judgement.
 */
export async function prepareWalkthrough(input: {
  lane: RegistrationLane;
  facts: WalkthroughFacts;
  write: WalkthroughWriter;
}): Promise<WalkthroughPrepared> {
  if (input.lane.kind === 'current' || input.lane.kind === 'auto') return { action: 'continue' };
  if (input.lane.kind === 'unread') return { action: 'unread' };
  const bubbles = await input.write(input.facts);
  if (!bubbles) return { action: 'unwritten' };
  if (walkthroughShapeViolations(bubbles, input.facts).length > 0) return { action: 'unwritten' };
  const replies = walkthroughReplies(bubbles, input.lane.url);
  if (!replies) return { action: 'unwritten' };
  return { action: 'ready', replies };
}

/**
 * Sends the bubbles the walkthrough already composed, through the plan's
 * existing door. The number is resolved in deliverSignupBubbles. A missing
 * door is named, not replaced with a new one.
 */
export async function sendWalkthroughBubbles(
  database: Database,
  transport: ChannelTransport | null,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    replies: readonly string[];
    now: Date;
  },
): Promise<'sent' | 'failed' | 'withheld'> {
  if (!transport) {
    console.warn({ absent: 'transport' }, 'signup walkthrough: not sent');
    return 'failed';
  }
  return deliverSignupBubbles(database, transport, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    bubbles: input.replies,
    dedupeKey: `signup-walkthrough:${input.offerId}`,
    now: input.now,
  });
}
