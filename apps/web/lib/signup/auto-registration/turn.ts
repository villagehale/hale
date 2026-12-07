import type { Database } from '@hale/db';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { pageOps } from '~/lib/monitoring/failure-page';
import {
  type RegistrationPageFetch,
  createRegistrationPageBytesFetch,
} from '~/lib/registration/page';

import { classifyAddressControls } from './address-read';
import { autoRegistrationEnabled } from './flag';
import {
  type RegistrationLane,
  decideRegistrationLane,
  prepareWalkthrough,
  sendWalkthroughBubbles,
} from './lane';
import { readParentAddress } from './profile';
import type { DetectedPlatform } from './types';
import { type WalkthroughWriter, createWalkthroughWriter } from './walkthrough';

export interface OneShotHandoff {
  claimed: true;
  outcome: 'handed_back';
  reply: null;
  replies?: string[];
  deliverOnThread: boolean;
  unsent?: 'reply_unwritten';
}

export type OneShotAuto =
  | { action: 'continue' }
  | {
      action: 'fill';
      platform: DetectedPlatform;
      url: string;
      steps: string[];
      streetRequired: boolean;
      html: string;
    }
  | { action: 'done'; result: OneShotHandoff };

export type PlanAuto =
  | { action: 'continue' }
  | { action: 'fill'; html: string; streetRequired: boolean }
  | { action: 'told'; notice: 'sent' | 'failed' | 'withheld' };

type Audit = (after: {
  step: 'auto_registration';
  lane: string;
  platform: string | null;
}) => Promise<void>;

function writerOf(write: WalkthroughWriter | undefined): WalkthroughWriter {
  return write ?? createWalkthroughWriter(() => resolveReplyClient(undefined));
}

async function factsFor(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    childFirstName: string | null;
    sessionLabel: string | null;
  },
  lane: Extract<RegistrationLane, { kind: 'walkthrough' }>,
) {
  return {
    language: await readParentLanguage(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
    }),
    childFirstName: input.childFirstName,
    sessionLabel: input.sessionLabel,
    handoff: lane.handoff,
    untrusted_steps: lane.steps,
  };
}

/** The one-shot reply. The handler sends `replies`. This does not send them again. */
export async function handWalkthrough(input: {
  database: Database;
  familyId: string;
  parentUserId: string;
  offerId: string;
  childFirstName: string | null;
  sessionLabel: string | null;
  lane: Extract<RegistrationLane, { kind: 'walkthrough' | 'unread' }>;
  write?: WalkthroughWriter;
  finish: () => Promise<void>;
}): Promise<OneShotHandoff> {
  const prepared = await prepareWalkthrough({
    lane: input.lane,
    facts:
      input.lane.kind === 'walkthrough'
        ? await factsFor(input.database, input, input.lane)
        : {
            language: 'en',
            childFirstName: input.childFirstName,
            sessionLabel: input.sessionLabel,
            handoff: 'link_follows',
            untrusted_steps: [],
          },
    write: writerOf(input.write),
  });
  await input.finish();
  if (prepared.action === 'ready') {
    return {
      claimed: true,
      outcome: 'handed_back',
      reply: null,
      replies: prepared.replies,
      deliverOnThread: true,
    };
  }
  const reason = prepared.action === 'unread' ? 'page_unread' : 'unwritten';
  await pageOps(input.database, {
    site: 'registration_walkthrough_unwritten',
    facts: { reason },
    ref: input.offerId,
  });
  return {
    claimed: true,
    outcome: 'handed_back',
    reply: null,
    deliverOnThread: false,
    unsent: 'reply_unwritten',
  };
}

/**
 * On: read the page and either fill it or hand the exact link back.
 * Off: today's path, and no fetch. There is no platform list.
 */
export async function oneShotAutoRegistration(input: {
  env: Record<string, string | undefined>;
  database: Database;
  familyId: string;
  parentUserId: string;
  offerId: string;
  url: string;
  childFirstName: string | null;
  sessionLabel: string | null;
  fetchPage?: (url: string) => Promise<RegistrationPageFetch>;
  write?: WalkthroughWriter;
  audit: Audit;
  finish: () => Promise<void>;
}): Promise<OneShotAuto> {
  if (!autoRegistrationEnabled(input.env)) return { action: 'continue' };
  const profile = await readParentAddress(input.database, input.familyId);
  const lane = await decideRegistrationLane({
    env: input.env,
    url: input.url,
    profile,
    fetchPage: input.fetchPage ?? createRegistrationPageBytesFetch(),
    classify: classifyAddressControls,
  });
  await input.audit({
    step: 'auto_registration',
    lane: lane.kind,
    platform: lane.kind === 'auto' || lane.kind === 'walkthrough' ? lane.platform : null,
  });
  if (lane.kind === 'current') return { action: 'continue' };
  if (lane.kind === 'auto') {
    return {
      action: 'fill',
      platform: lane.platform,
      url: lane.url,
      steps: lane.steps,
      streetRequired: lane.streetRequired,
      html: lane.html,
    };
  }
  return {
    action: 'done',
    result: await handWalkthrough({ ...input, lane }),
  };
}

/** Plan lane. A walkthrough is sent here, then the caller ends the plan without a second text. */
export async function planAutoRegistration(input: {
  env: Record<string, string | undefined>;
  database: Database;
  familyId: string;
  parentUserId: string;
  offerId: string;
  url: string;
  now: Date;
  childFirstName: string | null;
  sessionLabel: string | null;
  fetchPage?: (url: string) => Promise<RegistrationPageFetch>;
  write?: WalkthroughWriter;
  /** The plan notice door. The walkthrough does not open a second one. */
  transport?: ChannelTransport | null;
  audit: Audit;
}): Promise<PlanAuto> {
  if (!autoRegistrationEnabled(input.env)) return { action: 'continue' };
  const profile = await readParentAddress(input.database, input.familyId);
  const lane = await decideRegistrationLane({
    env: input.env,
    url: input.url,
    profile,
    fetchPage: input.fetchPage ?? createRegistrationPageBytesFetch(),
    classify: classifyAddressControls,
  });
  await input.audit({
    step: 'auto_registration',
    lane: lane.kind,
    platform: lane.kind === 'auto' || lane.kind === 'walkthrough' ? lane.platform : null,
  });
  if (lane.kind === 'current' || lane.kind === 'auto') {
    return lane.kind === 'auto'
      ? { action: 'fill', html: lane.html, streetRequired: lane.streetRequired }
      : { action: 'continue' };
  }
  if (lane.kind === 'unread') {
    await pageOps(input.database, {
      site: 'registration_walkthrough_unwritten',
      facts: { reason: 'page_unread' },
      ref: input.offerId,
    });
    return { action: 'told', notice: 'withheld' };
  }
  const prepared = await prepareWalkthrough({
    lane,
    facts: await factsFor(input.database, input, lane),
    write: writerOf(input.write),
  });
  if (prepared.action !== 'ready') {
    await pageOps(input.database, {
      site: 'registration_walkthrough_unwritten',
      facts: { reason: 'unwritten' },
      ref: input.offerId,
    });
    return { action: 'told', notice: 'withheld' };
  }
  const notice = await sendWalkthroughBubbles(input.database, input.transport ?? null, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerId: input.offerId,
    replies: prepared.replies,
    now: input.now,
  });
  if (notice === 'failed') {
    await pageOps(input.database, {
      site: 'registration_walkthrough_unwritten',
      facts: { reason: 'send_failed' },
      ref: input.offerId,
    });
  }
  return { action: 'told', notice };
}
