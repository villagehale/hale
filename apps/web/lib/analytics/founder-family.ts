import type { Database } from '@hale/db';
import { resolveFounderChannel } from '~/lib/channel/founder/channel';

/**
 * The founder's family id, or null. A missing founder is an ordinary answer.
 * A lookup that throws is logged and named, and analytics continues without
 * the tag (rule #11). The phone the resolver decrypts is not returned.
 */
export async function founderFamilyIdOrNull(database: Database): Promise<string | null> {
  try {
    const founder = await resolveFounderChannel(database);
    return founder?.familyId ?? null;
  } catch (err) {
    console.warn('analytics: founder family lookup failed', {
      name: err instanceof Error ? err.name : 'unknown',
    });
    return null;
  }
}
