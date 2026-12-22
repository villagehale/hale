import { type Database, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import { writeFact } from '~/lib/memory/facts';
import { signupPageAnswers } from '~/lib/memory/store';

import {
  type EmergencyContact,
  type FamilyMemory,
  type MemoryField,
  type MemoryUpdate,
  blankMemory,
  memoryWithPlanWaiver,
  remember,
} from './memory';

/**
 * Family memory for a registration form. Phone and the emergency phone are
 * ciphertext. Nothing here is written to a log.
 */
export async function loadFamilyMemory(
  database: Database,
  input: { familyId: string; childId: string; parentUserId: string },
): Promise<FamilyMemory> {
  const memory = blankMemory();
  const [family] = await database
    .select({
      streetAddress: schema.families.streetAddress,
      parentPhoneEncrypted: schema.families.parentPhoneEncrypted,
      activityWaiverAccepted: schema.families.activityWaiverAccepted,
    })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  memory.streetAddress = family?.streetAddress?.trim() || null;
  memory.waiverAccepted = family?.activityWaiverAccepted ?? null;
  memory.parentPhone = openPhone(family?.parentPhoneEncrypted ?? null);

  const [user] = await database
    .select({ name: schema.users.name, email: schema.users.email })
    .from(schema.users)
    .where(eq(schema.users.id, input.parentUserId))
    .limit(1);
  memory.parentName = user?.name?.trim() || null;
  memory.parentEmail = user?.email?.trim() || null;

  const [child] = await database
    .select({
      name: schema.children.name,
      lastName: schema.children.lastName,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
      medicalNotes: schema.children.medicalNotes,
      allergyNotes: schema.children.allergyNotes,
    })
    .from(schema.children)
    .where(and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)))
    .limit(1);
  memory.childFirstName = child?.name?.trim() || null;
  memory.childLastName = child?.lastName?.trim() || null;
  memory.childDob = child?.dobPrecision === 'exact' ? (child.dateOfBirth ?? null) : null;
  memory.medicalNotes = child?.medicalNotes ?? null;
  memory.allergyNotes = child?.allergyNotes ?? null;

  if (!memory.parentPhone) {
    const [channel] = await database
      .select({ phone: schema.parentChannels.phoneE164Encrypted })
      .from(schema.parentChannels)
      .where(
        and(
          eq(schema.parentChannels.userId, input.parentUserId),
          isNull(schema.parentChannels.revokedAt),
        ),
      )
      .limit(1);
    memory.parentPhone = openPhone(channel?.phone ?? null);
  }

  const [emergency] = await database
    .select({
      name: schema.familyEmergencyContacts.name,
      phoneEncrypted: schema.familyEmergencyContacts.phoneEncrypted,
      relationship: schema.familyEmergencyContacts.relationship,
    })
    .from(schema.familyEmergencyContacts)
    .where(eq(schema.familyEmergencyContacts.familyId, input.familyId))
    .limit(1);
  const emergencyPhone = openPhone(emergency?.phoneEncrypted ?? null);
  if (emergency && emergencyPhone) {
    memory.emergencyContact = {
      name: emergency.name,
      phone: emergencyPhone,
      relationship: emergency.relationship,
    };
  }
  memory.pageAnswers = await signupPageAnswers(database, {
    familyId: input.familyId,
    readerUserId: input.parentUserId,
  });
  return memory;
}

/**
 * The plan already recorded the waiver. Intake treats that as known, and stores
 * it on the family so the fill can tick the form.
 */
export async function satisfyPlanWaiver(
  database: Database,
  input: { familyId: string; offerId: string; now: Date },
  memory: FamilyMemory,
): Promise<FamilyMemory> {
  if (memory.waiverAccepted !== null) return memory;
  const [offer] = await database
    .select({ accepted: schema.authorizedSignupOffers.planWaiverAccepted })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, input.offerId),
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
      ),
    )
    .limit(1);
  const next = memoryWithPlanWaiver(memory, offer?.accepted);
  if (next.waiverAccepted !== true) return memory;
  await database
    .update(schema.families)
    .set({ activityWaiverAccepted: true, updatedAt: input.now })
    .where(eq(schema.families.id, input.familyId));
  return next;
}

const SIGNUP_FACT_PREFIX = 'signup_field:';

/** A page field the parent answered once. Family-wide, so the next run does not ask. */
export async function rememberSignupFact(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    key: string;
    text: string;
    now: Date;
    childId: string;
  },
): Promise<FamilyMemory> {
  const text = input.text.trim();
  const key = input.key.trim();
  if (text && /^[a-z0-9_]+$/.test(key)) {
    await writeFact(database, {
      familyId: input.familyId,
      childId: null,
      factType: 'logistic',
      factKey: `${SIGNUP_FACT_PREFIX}${key}`,
      factValue: { text },
      confidence: 1,
      inferredBy: 'signup-field-read',
      heard: { in: 'family', userId: input.parentUserId },
      validFrom: input.now,
      memoryKind: 'lasting',
      memorySource: 'parent_message',
      sourcedAt: input.now,
    });
  }
  return loadFamilyMemory(database, input);
}

export async function rememberFamilyField(
  database: Database,
  input: {
    familyId: string;
    childId: string;
    parentUserId: string;
    update: MemoryUpdate;
    now: Date;
  },
): Promise<FamilyMemory> {
  const current = await loadFamilyMemory(database, input);
  const next = remember(current, input.update);
  await writeField(database, input, next);
  return next;
}

async function writeField(
  database: Database,
  input: {
    familyId: string;
    childId: string;
    parentUserId: string;
    update: MemoryUpdate;
    now: Date;
  },
  memory: FamilyMemory,
): Promise<void> {
  const field: MemoryField = input.update.field;
  if (field === 'street_address') {
    await database
      .update(schema.families)
      .set({ streetAddress: memory.streetAddress, updatedAt: input.now })
      .where(eq(schema.families.id, input.familyId));
    return;
  }
  if (field === 'parent_phone') {
    await database
      .update(schema.families)
      .set({
        parentPhoneEncrypted: memory.parentPhone ? encryptString(memory.parentPhone) : null,
        updatedAt: input.now,
      })
      .where(eq(schema.families.id, input.familyId));
    return;
  }
  if (field === 'waiver') {
    await database
      .update(schema.families)
      .set({ activityWaiverAccepted: memory.waiverAccepted, updatedAt: input.now })
      .where(eq(schema.families.id, input.familyId));
    return;
  }
  if (field === 'parent_name' || field === 'parent_email') {
    await database
      .update(schema.users)
      .set({
        ...(field === 'parent_name' ? { name: memory.parentName } : {}),
        ...(field === 'parent_email' ? { email: memory.parentEmail } : {}),
        updatedAt: input.now,
      })
      .where(eq(schema.users.id, input.parentUserId));
    return;
  }
  if (field === 'child_first_name' || field === 'child_last_name' || field === 'child_dob') {
    await database
      .update(schema.children)
      .set({
        ...(field === 'child_first_name' ? { name: memory.childFirstName } : {}),
        ...(field === 'child_last_name' ? { lastName: memory.childLastName } : {}),
        ...(field === 'child_dob' && memory.childDob
          ? { dateOfBirth: memory.childDob, dobPrecision: 'exact' }
          : {}),
        updatedAt: input.now,
      })
      .where(
        and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)),
      );
    return;
  }
  if (field === 'medical_notes' || field === 'allergy_notes') {
    await database
      .update(schema.children)
      .set({
        ...(field === 'medical_notes' ? { medicalNotes: memory.medicalNotes } : {}),
        ...(field === 'allergy_notes' ? { allergyNotes: memory.allergyNotes } : {}),
        updatedAt: input.now,
      })
      .where(
        and(eq(schema.children.id, input.childId), eq(schema.children.familyId, input.familyId)),
      );
    return;
  }
  if (field === 'emergency_contact' && memory.emergencyContact) {
    await writeEmergency(database, input.familyId, memory.emergencyContact, input.now);
  }
}

async function writeEmergency(
  database: Database,
  familyId: string,
  contact: EmergencyContact,
  now: Date,
): Promise<void> {
  const phoneEncrypted = encryptString(contact.phone);
  await database
    .insert(schema.familyEmergencyContacts)
    .values({
      familyId,
      name: contact.name.trim(),
      phoneEncrypted,
      relationship: contact.relationship.trim(),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.familyEmergencyContacts.familyId,
      set: {
        name: contact.name.trim(),
        phoneEncrypted,
        relationship: contact.relationship.trim(),
        updatedAt: now,
      },
    });
}

function openPhone(blob: string | null): string | null {
  if (!blob) return null;
  try {
    const phone = decryptString(blob).trim();
    return phone.length > 0 ? phone : null;
  } catch {
    return null;
  }
}
