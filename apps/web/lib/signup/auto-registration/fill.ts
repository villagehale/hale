import type { Database } from '@hale/db';
import { readableSavedSignupLogin, saveGeneratedSignupAccount } from '../auto-account';
import type { ShareableSignupField } from '../consent';
import { grantAnsweredFields } from '../consent';

import { type AutoEffect, type AutoRunState, decideAutoStep, freshAutoRun } from './flow';
import { type FamilyMemory, type MemoryField, isKnown, requiredFromPage } from './memory';
import { loadFamilyMemory, satisfyPlanWaiver } from './memory-store';
import { accountUsernameFor, pageFieldGaps } from './page-fit';

export function memoryShareSlot(field: MemoryField): ShareableSignupField {
  switch (field) {
    case 'parent_name':
      return 'parent_first_name';
    case 'child_first_name':
    case 'child_last_name':
    case 'child_dob':
    case 'parent_email':
    case 'parent_phone':
    case 'street_address':
    case 'emergency_contact':
    case 'medical_notes':
    case 'allergy_notes':
    case 'waiver':
      return field;
    default:
      return 'child_first_name';
  }
}

export function slotsToGrant(
  memory: FamilyMemory,
  required: readonly MemoryField[],
): ShareableSignupField[] {
  return required.filter((field) => isKnown(memory, field)).map(memoryShareSlot);
}

export type AutoFillReady = {
  action: 'go';
  creatingAccount: boolean;
  state: AutoRunState;
  required: MemoryField[];
};

export type AutoFillAsk = {
  action: 'ask';
  field: string;
  label: string | null;
  state: AutoRunState;
  required: MemoryField[];
};

export type AutoFillStop = {
  action: 'flag_off' | 'walkthrough' | 'wait';
  state: AutoRunState;
  required: MemoryField[];
};

/**
 * Fills from family memory. A field Hale has never seen is one question.
 * Account creation runs only after the yes, and only when the password can
 * be stored.
 */
export async function prepareAutoFill(
  database: Database,
  input: {
    familyId: string;
    childId: string;
    parentUserId: string;
    html: string;
    streetRequired: boolean;
    alreadyApproved: boolean;
    state: AutoRunState | null;
    messageId: string | null;
    activityKey: string;
    providerHost: string;
    now: Date;
    offerId?: string;
    random?: (bytes: number) => Buffer;
  },
): Promise<AutoFillReady | AutoFillAsk | AutoFillStop> {
  const loaded = await loadFamilyMemory(database, input);
  const memory = input.offerId
    ? await satisfyPlanWaiver(
        database,
        { familyId: input.familyId, offerId: input.offerId, now: input.now },
        loaded,
      )
    : loaded;
  const known = {
    ...(memory.pageAnswers ?? {}),
    ...(memory.parentEmail ? { parent_email: memory.parentEmail } : {}),
    ...(memory.parentPhone ? { parent_phone: memory.parentPhone } : {}),
    ...(memory.parentName ? { parent_name: memory.parentName } : {}),
    ...(memory.streetAddress ? { street_address: memory.streetAddress } : {}),
    ...(memory.childFirstName ? { child_first_name: memory.childFirstName } : {}),
    ...(memory.childLastName ? { child_last_name: memory.childLastName } : {}),
    ...(memory.childDob ? { child_dob: memory.childDob } : {}),
  };
  const savedLogin = await readableSavedSignupLogin(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    providerHost: input.providerHost,
    now: input.now,
  });
  const required = requiredFromPage(input.html, input.streetRequired, { savedLogin });
  // Ask only what this signup still needs. Grant every known field the page
  // would have required without a saved login, so the run still receives them.
  const grantRequired = requiredFromPage(input.html, input.streetRequired);
  const prior = {
    ...(input.state ?? freshAutoRun()),
    hasStoredLogin: savedLogin || input.state?.hasStoredLogin === true,
  };
  const generated = accountUsernameFor({
    email: memory.parentEmail,
    parentName: memory.parentName,
    html: input.html,
    random: input.random,
  });
  const decided = decideAutoStep({
    state: {
      ...prior,
      pageQueue: pageFieldGaps(input.html, known),
      accountUsername: generated ?? prior.accountUsername,
    },
    memory,
    required,
    alreadyApproved: input.alreadyApproved,
  });
  if (input.messageId) {
    await grantAnsweredFields(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      messageId: input.messageId,
      activityKey: input.activityKey,
      providerHost: input.providerHost,
      fields: slotsToGrant(memory, grantRequired),
      now: input.now,
    });
  }
  return applyEffect(database, input, memory, required, decided.state, decided.effect);
}

async function applyEffect(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    alreadyApproved: boolean;
    now: Date;
  },
  memory: FamilyMemory,
  required: MemoryField[],
  state: AutoRunState,
  effect: AutoEffect,
): Promise<AutoFillReady | AutoFillAsk | AutoFillStop> {
  if (effect.type === 'ask_field') {
    return { action: 'ask', field: effect.field, label: null, state, required };
  }
  if (effect.type === 'ask_page_field') {
    return { action: 'ask', field: effect.field.key, label: effect.field.label, state, required };
  }
  if (effect.type === 'walkthrough') {
    return { action: 'walkthrough', state, required };
  }
  if (effect.type === 'create_account') {
    if (
      await readableSavedSignupLogin(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        providerHost: input.providerHost,
        now: input.now,
      })
    ) {
      return {
        action: 'go',
        creatingAccount: false,
        state: { ...state, phase: 'registering', hasStoredLogin: true },
        required,
      };
    }
    const saved = await saveGeneratedSignupAccount(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      providerHost: input.providerHost,
      username: state.accountUsername ?? memory.parentEmail ?? '',
      parentSaidYes: state.parentSaidYes || input.alreadyApproved,
      now: input.now,
    });
    if (!saved.ok) return { action: 'flag_off', state, required };
    return {
      action: 'go',
      creatingAccount: true,
      state: { ...state, hasStoredLogin: true },
      required,
    };
  }
  if (effect.type === 'none' && state.phase === 'awaiting_field') {
    return { action: 'wait', state, required };
  }
  return { action: 'go', creatingAccount: false, state, required };
}
