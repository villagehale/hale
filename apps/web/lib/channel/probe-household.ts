import { type Database, schema } from '@hale/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { decryptString } from '~/lib/crypto/string-cipher';

/**
 * Which households a production probe may touch.
 *
 * A family is safe for a chat hold when every phone on it is in the fictional
 * +1 437-555 range. `PROD_PROBE_FAMILIES` can name a family that has no phone
 * yet. A family that has any real number is never safe, even when it is listed
 * (rule #1). The inbound door is stricter: a family is accepted only when it
 * is listed there as well.
 */

type Env = Readonly<Record<string, string | undefined>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Listed probe families. Entries that are not UUIDs are ignored. The list does not arm the door. */
export function prodProbeFamilyIds(env: Env): ReadonlySet<string> {
  const raw = env.PROD_PROBE_FAMILIES ?? '';
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter((id) => UUID.test(id)),
  );
}

interface Ciphertexts {
  /** The original early false: a family with no members is not "all synthetic". */
  noMembers: boolean;
  ciphertexts: string[];
}

async function loadProbeCiphertexts(database: Database, familyId: string): Promise<Ciphertexts> {
  const members = await database
    .select({ userId: schema.familyMembers.userId })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, familyId));
  const userIds = [...new Set(members.map((m) => m.userId))];
  const byMember =
    userIds.length === 0
      ? []
      : await database
          .select({ phoneE164Encrypted: schema.parentChannels.phoneE164Encrypted })
          .from(schema.parentChannels)
          .where(
            and(
              inArray(schema.parentChannels.userId, userIds),
              eq(schema.parentChannels.kind, 'sms'),
            ),
          );
  const sameFamily = await database
    .select({ phoneE164Encrypted: schema.parentChannels.phoneE164Encrypted })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.familyId, familyId));
  return {
    noMembers: userIds.length === 0,
    ciphertexts: [...byMember, ...sameFamily].map((c) => c.phoneE164Encrypted),
  };
}

/** Every SMS channel of every member of this family is a fictional probe number. */
export async function familyIsAllSyntheticProbe(
  database: Database,
  familyId: string,
): Promise<boolean> {
  const loaded = await loadProbeCiphertexts(database, familyId);
  if (loaded.noMembers) return false;
  if (loaded.ciphertexts.length === 0) return false;
  return loaded.ciphertexts.every((c) => isSyntheticProbeNumber(decryptString(c)));
}

export type ProbeHouseholdDecision = 'allow' | 'real_number' | 'not_probe';

/**
 * Whether this family is a probe household for a chat hold. Any real or
 * unreadable number refuses, including a family named in `PROD_PROBE_FAMILIES`.
 * An all-fictional family is held without being listed. A listed family with
 * no phone is held. The inbound door also requires the family to be listed.
 */
export async function probeHouseholdDecision(
  database: Database,
  familyId: string,
  env: Env,
): Promise<ProbeHouseholdDecision> {
  const loaded = await loadProbeCiphertexts(database, familyId);
  let phones: string[];
  try {
    phones = loaded.ciphertexts.map((c) => decryptString(c));
  } catch {
    return 'real_number';
  }
  if (phones.some((phone) => !isSyntheticProbeNumber(phone))) return 'real_number';
  if (phones.length > 0) return 'allow';
  if (prodProbeFamilyIds(env).has(familyId.trim().toLowerCase())) return 'allow';
  return 'not_probe';
}

/** Every family this number is on, including a revoked or unverified channel. */
export async function familyIdsForPhone(database: Database, phone: string): Promise<string[]> {
  const rows = await database
    .select({ familyId: schema.parentChannels.familyId })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phone)));
  return [...new Set(rows.map((row) => row.familyId))];
}

/**
 * Families this Linq chat belongs to. The household group id is one source.
 * A seat, a shared-group join, or an inbound message in the chat is another.
 * A seat or join that has ended is not this chat's family. An inbound message
 * stays: the family texted here.
 */
async function familyIdsForLinqChat(database: Database, chatId: string): Promise<string[]> {
  const owned = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.linqGroupChatId, chatId));
  const seated = await database
    .select({ familyId: schema.linqGroupMembers.familyId })
    .from(schema.linqGroupMembers)
    .where(
      and(eq(schema.linqGroupMembers.chatId, chatId), isNull(schema.linqGroupMembers.removedAt)),
    );
  const joined = await database
    .select({ familyId: schema.linqMultiFamilyJoins.familyId })
    .from(schema.linqMultiFamilyJoins)
    .where(
      and(
        eq(schema.linqMultiFamilyJoins.chatId, chatId),
        isNull(schema.linqMultiFamilyJoins.leftAt),
      ),
    );
  const inbound = await database
    .select({ familyId: schema.channelMessages.familyId })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.providerChatId, chatId),
        eq(schema.channelMessages.direction, 'in'),
      ),
    );
  return [
    ...new Set([
      ...owned.map((row) => row.id),
      ...seated.map((row) => row.familyId),
      ...joined.map((row) => row.familyId),
      ...inbound.map((row) => row.familyId),
    ]),
  ];
}

/**
 * Synthetic numbers of every probe household on this Linq chat, or null when
 * none of the resolved families is one. An empty list is a probe household
 * with no phone yet: the caller still holds the send. A decrypt failure while
 * reading a household already decided to be a probe throws, so the send is
 * retried rather than handed to Linq.
 */
export async function syntheticPhonesForProbeChat(
  database: Database,
  chatId: string,
  env: Env,
): Promise<string[] | null> {
  const familyIds = await familyIdsForLinqChat(database, chatId);
  if (familyIds.length === 0) return null;
  const phones: string[] = [];
  let probe = false;
  for (const familyId of familyIds) {
    if ((await probeHouseholdDecision(database, familyId, env)) !== 'allow') continue;
    probe = true;
    const loaded = await loadProbeCiphertexts(database, familyId);
    for (const ciphertext of loaded.ciphertexts) {
      const phone = decryptString(ciphertext);
      if (isSyntheticProbeNumber(phone)) phones.push(phone);
    }
  }
  if (!probe) return null;
  return [...new Set(phones)];
}
