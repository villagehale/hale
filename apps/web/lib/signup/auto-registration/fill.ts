import type { Database } from '@hale/db';
import { saveGeneratedSignupAccount } from '../auto-account';
import type { ShareableSignupField } from '../consent';
import { grantAnsweredFields } from '../consent';

import { type AutoEffect, type AutoRunState, decideAutoStep, freshAutoRun } from './flow';
import { type FamilyMemory, type MemoryField, isKnown, requiredFromPage } from './memory';
import { loadFamilyMemory } from './memory-store';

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
  field: MemoryField;
  state: AutoRunState;
  required: MemoryField[];
};

export type AutoFillStop = {
  action: 'flag_off' | 'walkthrough';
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
  },
): Promise<AutoFillReady | AutoFillAsk | AutoFillStop> {
  const memory = await loadFamilyMemory(database, input);
  const required = requiredFromPage(input.html, input.streetRequired);
  const decided = decideAutoStep({
    state: input.state ?? freshAutoRun(),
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
      fields: slotsToGrant(memory, required),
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
    return { action: 'ask', field: effect.field, state, required };
  }
  if (effect.type === 'walkthrough') {
    return { action: 'walkthrough', state, required };
  }
  if (effect.type === 'create_account') {
    const saved = await saveGeneratedSignupAccount(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      providerHost: input.providerHost,
      username: memory.parentEmail ?? '',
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
  return { action: 'go', creatingAccount: false, state, required };
}
