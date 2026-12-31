import type { Database } from '@hale/db';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { pageOps } from '~/lib/monitoring/failure-page';

import { readableSavedSignupLogin, saveGeneratedSignupAccount } from '../auto-account';
import { grantAnsweredFields } from '../consent';
import { sendApprovedAfterLastField } from '../plan/fill-ask';
import type { PlanReplyWriter } from '../plan/writer';
import { slotsToGrant } from './fill';
import { advance } from './flow';
import { isKnown } from './memory';
import { rememberFamilyField, rememberSignupFact, satisfyPlanWaiver } from './memory-store';
import {
  defaultAskClient,
  readFieldAnswer,
  readPageFieldAnswer,
  readParentIn,
  writeFieldAsk,
} from './parent-ask';
import { type ParkedOffer, loadParkedOffer, savePersistedAuto } from './persist';

export interface ParkedReply {
  claimed: true;
  outcome: string;
  reply: string | null;
  replies?: string[];
  deliverOnThread: boolean;
  unsent?: 'reply_unwritten';
  offerId?: string;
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
    pageAnswerRead?: typeof readPageFieldAnswer;
    parentInRead?: typeof readParentIn;
    fieldAskWrite?: typeof writeFieldAsk;
    planWriter?: PlanReplyWriter;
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
  const pageField = parked.persisted.state.pendingPageField;
  if (pageField) {
    const text = await (input.pageAnswerRead ?? readPageFieldAnswer)(client, pageField, input.body);
    if (!text) {
      await pageOps(database, {
        site: 'registration_walkthrough_unwritten',
        facts: { reason: 'field_unread' },
        ref: parked.offerId,
      });
      return { kind: 'reply', reply: quiet() };
    }
    const remembered = await rememberSignupFact(database, {
      familyId: input.familyId,
      childId: parked.childId,
      parentUserId: input.parentUserId,
      key: pageField.key,
      text,
      now: input.now,
    });
    const memory = await satisfyPlanWaiver(
      database,
      { familyId: input.familyId, offerId: parked.offerId, now: input.now },
      remembered,
    );
    const next = advance(parked.persisted.state, {
      type: 'page_field_answered',
      key: pageField.key,
      stillMissing: !memory.pageAnswers?.[pageField.key]?.trim(),
      memory,
      required: parked.persisted.required,
    });
    return finishAnswered(database, input, parked, client, memory, next);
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
  const remembered = await rememberFamilyField(database, {
    familyId: input.familyId,
    childId: parked.childId,
    parentUserId: input.parentUserId,
    update,
    now: input.now,
  });
  const memory = await satisfyPlanWaiver(
    database,
    { familyId: input.familyId, offerId: parked.offerId, now: input.now },
    remembered,
  );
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
  return finishAnswered(database, input, parked, client, memory, next);
}

async function finishAnswered(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    fieldAskWrite?: typeof writeFieldAsk;
    planWriter?: PlanReplyWriter;
  },
  parked: ParkedOffer,
  client: () => ReturnType<typeof defaultAskClient>,
  memory: Awaited<ReturnType<typeof rememberFamilyField>>,
  next: ReturnType<typeof advance>,
): Promise<ParkedTurn> {
  if (next.effect.type === 'ask_field' || next.effect.type === 'ask_page_field') {
    const language = await readParentLanguage(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
    });
    const ask =
      next.effect.type === 'ask_page_field'
        ? { field: next.effect.field.key, label: next.effect.field.label, language }
        : { field: next.effect.field, language };
    const bubble = await (input.fieldAskWrite ?? writeFieldAsk)(client, ask);
    if (!bubble) {
      await pageOps(database, {
        site: 'registration_walkthrough_unwritten',
        facts: { reason: 'field_unwritten' },
        ref: parked.offerId,
      });
      return { kind: 'reply', reply: quiet() };
    }
    await savePersistedAuto(database, {
      offerId: parked.offerId,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      state: next.state,
      required: parked.persisted.required,
      now: input.now,
      releaseClaim: parked.planOpensAt !== null,
    });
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
  if (next.effect.type === 'walkthrough') {
    await savePersistedAuto(database, {
      offerId: parked.offerId,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      state: next.state,
      required: parked.persisted.required,
      now: input.now,
      releaseClaim: false,
    });
    return { kind: 'walkthrough', offer: parked };
  }
  if (parked.planOpensAt !== null) {
    const approved = await sendApprovedAfterLastField(database, input, parked);
    if (approved.unsent) {
      return {
        kind: 'reply',
        reply: {
          claimed: true,
          outcome: approved.outcome,
          reply: approved.reply,
          deliverOnThread: approved.deliverOnThread,
          unsent: approved.unsent,
          ...(approved.offerId ? { offerId: approved.offerId } : {}),
        },
      };
    }
    await savePersistedAuto(database, {
      offerId: parked.offerId,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      state: { ...next.state, phase: 'ready' },
      required: parked.persisted.required,
      now: input.now,
      releaseClaim: true,
    });
    return {
      kind: 'reply',
      reply: {
        claimed: true,
        outcome: approved.outcome,
        reply: approved.reply,
        deliverOnThread: approved.deliverOnThread,
        ...(approved.offerId ? { offerId: approved.offerId } : {}),
      },
    };
  }
  await savePersistedAuto(database, {
    offerId: parked.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    state: { ...next.state, phase: 'ready' },
    required: parked.persisted.required,
    now: input.now,
    releaseClaim: false,
  });
  let resumed = next.state;
  if (next.effect.type === 'create_account') {
    if (
      await readableSavedSignupLogin(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        providerHost: parked.providerHost,
        now: input.now,
      })
    ) {
      resumed = { ...next.state, phase: 'registering', hasStoredLogin: true };
    } else {
      const saved = await saveGeneratedSignupAccount(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        providerHost: parked.providerHost,
        username: next.state.accountUsername ?? memory.parentEmail ?? '',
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
