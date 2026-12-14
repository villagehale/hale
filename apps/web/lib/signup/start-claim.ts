import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';

/**
 * A start claim is Hale saying a sign-up run is already under way.
 *
 * "I'll fill it in and stop at payment" is the offer: the run has not started.
 * "Getting Leo started" and a bare "On it." are the claim. Hard rule #11: a run
 * that was not created is not reported as started.
 */

const SIGNUP_WORD = /\bsign[\s-]?ups?\b|\bsigning\b/i;
const UNDERWAY = /\b(?:started|starting|in progress)\b/i;
const GETTING_STARTED = /\bgetting\b[^.?!]{0,48}\bstarted\b/i;
const STARTING_NOW = /\bstarting now\b/i;
const ON_IT = /^on it[.!]?\s*$/i;
const NEGATED =
  /\b(?:not|never|don't|do not|didn't|did not|won't|will not|haven't|have not|hasn't|has not|cannot|can't)\b/i;

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** True when this text tells the parent a sign-up run is already going. */
export function claimsSignupStarted(text: string): boolean {
  const body = text.trim();
  if (!body) return false;
  if (ON_IT.test(body)) return true;
  for (const sentence of sentences(body)) {
    if (sentence.includes('?') || NEGATED.test(sentence)) continue;
    if (STARTING_NOW.test(sentence)) return true;
    if (GETTING_STARTED.test(sentence) && SIGNUP_WORD.test(sentence)) return true;
    if (SIGNUP_WORD.test(sentence) && UNDERWAY.test(sentence)) return true;
  }
  return false;
}

function runIdOf(resume: unknown): string | null {
  if (!resume || typeof resume !== 'object') return null;
  const id = (resume as { runId?: unknown }).runId;
  return typeof id === 'string' && id.trim().length > 0 ? id : null;
}

/**
 * A run id already stored on one of this family's sign-up offers, or null.
 * A lookup that fails is null: the claim does not go out, and the failure is logged.
 */
export async function loadSignupRunId(
  database: Database,
  familyId: string,
): Promise<string | null> {
  try {
    const rows = await database
      .select({ resume: schema.authorizedSignupOffers.planResume })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, familyId))
      .limit(40);
    for (const row of rows) {
      const id = runIdOf(row.resume);
      if (id) return id;
    }
    return null;
  } catch (err) {
    console.error(
      JSON.stringify({
        type: 'signup_run_id_unread',
        name: err instanceof Error ? err.name : 'unknown',
      }),
    );
    return null;
  }
}

/**
 * A text that does not claim a start may be sent. A start claim may be sent only
 * when `runId` is the id of a run row. `runId` is loaded only when the text claims one.
 */
export async function signupStartMaySend(
  text: string,
  runId: string | null | (() => Promise<string | null>),
): Promise<boolean> {
  if (!claimsSignupStarted(text)) return true;
  const id = typeof runId === 'function' ? await runId() : runId;
  return typeof id === 'string' && id.trim().length > 0;
}
