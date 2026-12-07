import type { Database } from '@hale/db';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { pageOps } from '~/lib/monitoring/failure-page';

import { saveGeneratedSignupAccount } from '../auto-account';
import { grantAnsweredFields } from '../consent';
import { slotsToGrant } from './fill';
import { advance } from './flow';
import { isKnown } from './memory';
import { rememberFamilyField } from './memory-store';
import { defaultAskClient, readFieldAnswer, readParentIn, writeFieldAsk } from './parent-ask';
import { type ParkedOffer, loadParkedOffer, savePersistedAuto } from './persist';

export interface ParkedReply {
  claimed: true;
  outcome: 'awaiting_parent';
  reply: null;
  replies?: string[];
  deliverOnThread: boolean;
  unsent?: 'reply_unwritten';
}

export type ParkedTurn =
  | { kind: 'none' }
  | { kind: 'reply'; reply: ParkedReply }
  | { kind: 'browser'; offer: ParkedOffer }
  | { kind: 'login_card'; offer: ParkedOffer }
  | { kind: 'walkthrough'; offer: ParkedOffer };

/**
 * A parked auto-registration. An SMS code is not claimed: the text relay is a
 * later change. A field answer is stored and not asked again.
 */
export async function answerParkedAuto(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    fieldAnswerRead?: typeof readFieldAnswer;
    parentInRead?: typeof readParentIn;
    fieldAskWrite?: typeof writeFieldAsk;
  },
): Promise<ParkedTurn> {
  const parked = await loadParkedOffer(database, input);
  if (!parked) return { kind: 'none' };
  if (parked.persisted.state.phase === 'awaiting_parent_code') return { kind: 'none' };
  const client = () => defaultAskClient();
  if (parked.persisted.state.phase === 'awaiting_parent_account') {
    const inside = await (input.parentInRead ?? readParentIn)(client, input.body);
    if (inside === null) {
      await pageOps(database, {
        site: 'registration_walkthrough_unwritten',
        facts: { reason: 'parent_in_unread' },
        ref: parked.offerId,
      });
      return { kind: 'reply', reply: quiet() };
    }
    if (!inside) return { kind: 'none' };
    const next = advance(parked.persisted.state, { type: 'parent_in' });
    await savePersistedAuto(database, {
      offerId: parked.offerId,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      state: next.state,
      required: parked.persisted.required,
      now: input.now,
      releaseClaim: parked.planOpensAt !== null,
    });
    if (next.effect.type === 'login_card') return { kind: 'login_card', offer: parked };
    return {
      kind: 'browser',
      offer: { ...parked, persisted: { ...parked.persisted, state: next.state } },
    };
  }
  const field = parked.persisted.state.pendingField;
  if (!field) return { kind: 'none' };
  const update = await (input.fieldAnswerRead ?? readFieldAnswer)(client, field, input.body);
  if (!update) {
    await pageOps(database, {
      site: 'registration_walkthrough_unwritten',
      facts: { reason: 'field_unread' },
      ref: parked.offerId,
    });
    return { kind: 'reply', reply: quiet() };
  }
  const memory = await rememberFamilyField(database, {
    familyId: input.familyId,
    childId: parked.childId,
    parentUserId: input.parentUserId,
    update,
    now: input.now,
  });
  if (parked.authorizingMessageId) {
    await grantAnsweredFields(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      messageId: parked.authorizingMessageId,
      activityKey: parked.activityKey,
      providerHost: parked.providerHost,
      fields: slotsToGrant(memory, parked.persisted.required),
      now: input.now,
    });
  }
  const next = advance(parked.persisted.state, {
    type: 'field_answered',
    field,
    stillMissing: !isKnown(memory, field),
    memory,
    required: parked.persisted.required,
  });
  if (next.effect.type === 'ask_field') {
    const language = await readParentLanguage(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
    });
    const bubble = await (input.fieldAskWrite ?? writeFieldAsk)(client, {
      field: next.effect.field,
      language,
    });
    await savePersistedAuto(database, {
      offerId: parked.offerId,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      state: next.state,
      required: parked.persisted.required,
      now: input.now,
      releaseClaim: parked.planOpensAt !== null,
    });
    if (!bubble) {
      await pageOps(database, {
        site: 'registration_walkthrough_unwritten',
        facts: { reason: 'field_unwritten' },
        ref: parked.offerId,
      });
      return { kind: 'reply', reply: quiet() };
    }
    return {
      kind: 'reply',
      reply: {
        claimed: true,
        outcome: 'awaiting_parent',
        reply: null,
        replies: [bubble],
        deliverOnThread: true,
      },
    };
  }
  await savePersistedAuto(database, {
    offerId: parked.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    state: next.state.phase === 'walkthrough' ? next.state : { ...next.state, phase: 'ready' },
    required: parked.persisted.required,
    now: input.now,
    releaseClaim: parked.planOpensAt !== null && next.effect.type !== 'walkthrough',
  });
  if (next.effect.type === 'walkthrough') return { kind: 'walkthrough', offer: parked };
  if (parked.planOpensAt !== null) {
    return {
      kind: 'reply',
      reply: { claimed: true, outcome: 'awaiting_parent', reply: null, deliverOnThread: false },
    };
  }
  let resumed = next.state;
  if (next.effect.type === 'create_account') {
    const saved = await saveGeneratedSignupAccount(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      providerHost: parked.providerHost,
      username: memory.parentEmail ?? '',
      parentSaidYes: true,
      now: input.now,
    });
    if (!saved.ok) {
      await pageOps(database, {
        site: 'registration_walkthrough_unwritten',
        facts: { reason: 'credentials_flag_off' },
        ref: parked.offerId,
      });
      return { kind: 'reply', reply: quiet() };
    }
    resumed = { ...next.state, hasStoredLogin: true };
  }
  return {
    kind: 'browser',
    offer: { ...parked, persisted: { ...parked.persisted, state: resumed } },
  };
}

function quiet(): ParkedReply {
  return {
    claimed: true,
    outcome: 'awaiting_parent',
    reply: null,
    deliverOnThread: false,
    unsent: 'reply_unwritten',
  };
}
