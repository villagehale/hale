import { type Database, schema } from '@hale/db';
import { and, eq, inArray } from 'drizzle-orm';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { decryptString } from '~/lib/crypto/string-cipher';

/**
 * Which households a production probe may touch.
 *
 * A family is safe when every phone on it is in the fictional +1 437-555 range.
 * `PROD_PROBE_FAMILIES` can name a family that has no phone yet. A family that
 * has any real number is never safe, even when it is listed (rule #1).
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
 * Whether this family may be probed. Any real or unreadable number refuses,
 * including a family named in `PROD_PROBE_FAMILIES`. An all-fictional family
 * is allowed without being listed. A listed family with no phone is allowed.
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
 * Synthetic numbers of the family that owns this Linq chat, or null when the
 * chat is not a probe household. A decrypt failure is null: the caller must
 * not treat an unreadable family as fictional.
 */
export async function syntheticPhonesForProbeChat(
  database: Database,
  chatId: string,
  env: Env,
): Promise<string[] | null> {
  const rows = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.linqGroupChatId, chatId))
    .limit(1);
  const familyId = rows[0]?.id;
  if (!familyId) return null;
  if ((await probeHouseholdDecision(database, familyId, env)) !== 'allow') return null;
  const loaded = await loadProbeCiphertexts(database, familyId);
  const phones: string[] = [];
  for (const ciphertext of loaded.ciphertexts) {
    let phone: string;
    try {
      phone = decryptString(ciphertext);
    } catch {
      return null;
    }
    if (!isSyntheticProbeNumber(phone)) return null;
    phones.push(phone);
  }
  return [...new Set(phones)];
}
