import type { Database } from '@hale/db';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import type { RegistrationPageFetch } from '~/lib/registration/page';

import { deliverSignupBubbles } from '../deliver-bubbles';
import { addressFit, pageRequiresStreet, readAddressFields } from './address';
import { autoRegistrationArmed, platformAutoEnabled } from './flag';
import { pageStepLabels, readRegistrationPage } from './page-read';
import { detectPlatform } from './platforms';
import type { DetectedPlatform, ParentAddress, Platform } from './types';
import {
  type WalkthroughFacts,
  type WalkthroughWriter,
  walkthroughReplies,
  walkthroughShapeViolations,
} from './walkthrough';

export type RegistrationLane =
  | { kind: 'current' }
  | { kind: 'auto'; platform: Platform; url: string; steps: string[] }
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
 * Flag off, or on with no platform list: today's path, and the page is not fetched.
 * Armed: a platform on the list whose page fits the parent's address is filled.
 * Anything else is the walkthrough, or unread when the page was not read.
 */
export async function decideRegistrationLane(input: {
  env: Record<string, string | undefined>;
  url: string;
  profile: ParentAddress;
  fetchPage: (url: string) => Promise<RegistrationPageFetch>;
}): Promise<RegistrationLane> {
  if (!autoRegistrationArmed(input.env)) return { kind: 'current' };
  const read = await readRegistrationPage(input.url, input.fetchPage);
  if (read.status === 'unread') return { kind: 'unread', reason: read.reason };
  const platform = detectPlatform(read.url, read.html);
  const fit = addressFit(readAddressFields(read.html), input.profile);
  const addressBlocks = fit === 'mismatch' || fit === 'incomplete' || pageRequiresStreet(read.html);
  if (addressBlocks || !platformAutoEnabled(platform, input.env)) {
    return {
      kind: 'walkthrough',
      platform,
      url: read.url,
      handoff: addressBlocks ? 'address' : 'link_follows',
      steps: pageStepLabels(read.html),
    };
  }
  return { kind: 'auto', platform, url: read.url, steps: pageStepLabels(read.html) };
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

/** Sends the bubbles the walkthrough already composed. A missing door is named, not dropped. */
export async function sendWalkthroughBubbles(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    replies: readonly string[];
    now: Date;
  },
): Promise<'sent' | 'failed' | 'withheld'> {
  let transport: ReturnType<typeof createOutboundTransport>;
  try {
    transport = createOutboundTransport();
  } catch (err) {
    console.warn(
      { absent: 'transport', detail: err instanceof Error ? err.name : 'unknown' },
      'signup walkthrough: not sent',
    );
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
