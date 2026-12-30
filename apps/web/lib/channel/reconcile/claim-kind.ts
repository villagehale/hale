import type { ReplyLanguage } from '~/lib/channel/language';
import { buildClaimCandidates } from './candidates';
import {
  CLAIM_READ_MAX_BUDGET_MS,
  type ClaimReadFailure,
  type ClaimReader,
  geminiClaimReader,
} from './claim-reader';
import { type StateClaim, claimsNoLedgerCanBack, stateClaimsFromRead } from './claims';
import { claimReaderMode } from './flag';

/**
 * VIL-977 · classify Hale's own outbound claims with the existing claim-read skill.
 *
 * Paths that already enforce a claim read reuse that read. This helper is for the
 * seams that used to call the regex classifier and have no read of their own. The
 * production reader here stays on Gemini (`failover: false`): a new call must not
 * spend Bedrock.
 *
 * A failed read never invents a claim. Callers that used the regex only to decide
 * whether a sentence was sendable leave the parent reply alone and log the reason.
 */

export const CLAIM_KIND_FAMILY = 'claim-kind';

export type ClaimKindRead =
  | { status: 'read'; claims: StateClaim[] }
  | { status: 'skipped'; reason: 'off' }
  | { status: 'failed'; reason: ClaimReadFailure | 'threw' };

let sharedReader: ClaimReader | undefined;
let overrideReader: ClaimReader | null | undefined;

/** Tests install a scripted reader. Production leaves this unset. */
export function setSharedClaimKindReader(reader: ClaimReader | null): void {
  overrideReader = reader;
}

function readerForKind(): ClaimReader {
  if (overrideReader) return overrideReader;
  sharedReader ??= geminiClaimReader('adaptive');
  return sharedReader;
}

export async function readOutboundClaimKinds(input: {
  body: string;
  language?: ReplyLanguage | null;
  timeZone?: string;
  now?: Date;
  inbound?: string;
  reader?: ClaimReader;
}): Promise<ClaimKindRead> {
  if (input.body.trim() === '') return { status: 'read', claims: [] };
  if (!input.reader && overrideReader === undefined && claimReaderMode() === 'off') {
    return { status: 'skipped', reason: 'off' };
  }
  const timeZone = input.timeZone && input.timeZone.trim() !== '' ? input.timeZone : 'UTC';
  const now = input.now ?? new Date();
  try {
    const outcome = await (input.reader ?? readerForKind()).read({
      body: input.body,
      language: input.language ?? null,
      timeZone,
      now,
      ...(input.inbound !== undefined ? { inbound: input.inbound } : {}),
      candidates: buildClaimCandidates(CLAIM_KIND_FAMILY, [], timeZone),
      signal: AbortSignal.timeout(CLAIM_READ_MAX_BUDGET_MS),
      budgetMs: CLAIM_READ_MAX_BUDGET_MS,
    });
    if (outcome.status === 'failed') {
      console.error(
        { event: 'claim_kind_read_failed', reason: outcome.reason },
        'claim kind: the model read failed - no claim invented',
      );
      return { status: 'failed', reason: outcome.reason };
    }
    return { status: 'read', claims: stateClaimsFromRead(outcome) };
  } catch (err) {
    console.error(
      {
        event: 'claim_kind_read_failed',
        reason: 'threw',
        err: err instanceof Error ? err.constructor.name : 'unknown',
      },
      'claim kind: the model read failed - no claim invented',
    );
    return { status: 'failed', reason: 'threw' };
  }
}

/** Never-backable claims from a kind read. A skip or a failure is no claim. */
export function neverBackableFromRead(read: ClaimKindRead): StateClaim[] {
  if (read.status !== 'read') return [];
  return claimsNoLedgerCanBack(read.claims);
}
