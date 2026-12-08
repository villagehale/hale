import type { Database, schema } from '@hale/db';
import { sql } from 'drizzle-orm';
import type { AuditVerb } from '~/lib/trail/verbs';

/**
 * VIL-556, Barton 2026-12-08, 8:09 AM HST, relayed by Sloane.
 *
 * Content Hale received from a Google API (Gmail, Calendar, Drive), and anything
 * derived from it, email bodies included, may be sent only to {@link GOOGLE_CONTENT_PROVIDERS}.
 * That list is the rule: Anthropic, Jev (TypeSafe) via the Vercel AI Gateway, Google
 * Gemini via the gateway or direct, and AWS Bedrock models. Any other provider, such
 * as DeepSeek or an unknown gateway model, is refused for that content, whatever a
 * candidate-model flag says. This module permits. It does not choose a lane or light
 * a flag.
 *
 * The list lives HERE and nowhere else. A transport that can leave the process
 * (jev.ts, budgetedAiGateway in client.ts, the voice gateway) demands a
 * {@link ProviderClearance} minted for its own provider, and this module is the only
 * place one is minted. Minted clearances are tracked at runtime, so a cast throws at
 * the transport before any key is read or any request leaves. The first transport
 * check spends it, and the check succeeds only for the provider it names, so one
 * clearance buys one call for one provider.
 *
 * A refusal is a named outcome (rule #11): it is logged here, once, with the stage,
 * the provider and the refusal name only (never input text), and the caller returns
 * it while the Anthropic path runs instead. An origin the caller cannot prove is
 * refused for every provider. When the family witness cannot be read, refuse.
 *
 * WHAT THE family_state WITNESS RELIES ON. A family is "with Google" when EITHER holds:
 *  - an integrations row for a Google provider, in any status. Revoking keeps the row and
 *    nulls its tokens (integrations/store.ts, endGoogleConnections, which every
 *    disconnect and coparent/depart.ts go through), so a disconnect does not blind it.
 *    But integrations.user_id is ON DELETE CASCADE: deleting the parent who connected
 *    takes the row, while the family's Google-derived events, memory and messages stay.
 *  - an audit_log 'integration_connected' row naming a Google provider. saveConnection,
 *    the only writer of integrations, writes it in the same transaction, and audit_log
 *    is append-only and cascades only with the family (rule #6). This is what still
 *    refuses a provider that is not on the list after that parent's user row is deleted.
 * Both are pinned in provider-clearance.pglite.test.ts: a revoked Calendar row still
 * refuses a provider that is not on the list, and so does a deleted parent whose
 * integrations row cascaded. A family loses
 * both only with the family itself, and then no family state is left to send. A change
 * that deletes or rewrites audit_log rows, or a second writer of Google integrations
 * rows that skips the audit, would blind the refusal of a provider that is not on the list.
 *
 * @hale/db is imported for TYPES only. Both transports import this module, and
 * client.ts is reached from vitest.setup.ts, so a runtime @hale/db import here loads it
 * before any test file's vi.mock('drizzle-orm') applies (lib/loop/queries.test.ts).
 */

// No exported provider type exists in @hale/db; derived from the enum, never retyped.
type IntegrationProvider = (typeof schema.integrationProviderEnum.enumValues)[number];

/**
 * The only providers that may receive Google-derived content. The values are the ids
 * {@link clearForProvider} and {@link assertClearance} compare. Jev is TypeSafe
 * `typesafe-ai/jev` on the Vercel AI Gateway. Gemini is the Gemini API or a gateway
 * route to Gemini. Bedrock is an AWS Bedrock model.
 */
export const GOOGLE_CONTENT_PROVIDERS = {
  anthropic: 'anthropic',
  jev: 'jev',
  gemini: 'gemini',
  bedrock: 'bedrock',
} as const;

export type GoogleContentProvider =
  (typeof GOOGLE_CONTENT_PROVIDERS)[keyof typeof GOOGLE_CONTENT_PROVIDERS];

export function googleContentProviderAllowed(provider: string): provider is GoogleContentProvider {
  return (Object.values(GOOGLE_CONTENT_PROVIDERS) as readonly string[]).includes(provider);
}

export type ClearanceRefusal =
  /** The caller declared the input as Google content, and the provider is not on the list. */
  | 'google_derived_input'
  /** The caller cannot prove the input holds no Google content. */
  | 'origin_unproven'
  /** family_state: the family has or had a Google integrations row, in any status. */
  | 'family_has_google_connection'
  /** family_state: the witness read failed, so the answer is unknown (fail closed). */
  | 'origin_unreadable';

export type InputOrigin =
  /** The parent's own inbound words, not read from any Google API. */
  | { kind: 'parent_text' }
  | { kind: 'google' }
  | { kind: 'unproven' }
  /** Family-wide state (memory, conversations, bookings) with no per-row origin. */
  | { kind: 'family_state'; database: Database; familyId: string };

declare const clearanceBrand: unique symbol;

export interface ProviderClearance {
  readonly [clearanceBrand]: true;
  readonly provider: string;
  readonly basis: 'parent_text' | 'family_without_google' | 'allowlisted_provider';
}

export type ClearanceDecision = { cleared: ProviderClearance } | { refused: ClearanceRefusal };

/**
 * Exhaustive by type: a new integration_provider value fails to compile here until
 * someone classifies it. The scaffolded Google legs count, so a Classroom or Photos row
 * refuses a provider that is not on the list before either ever syncs. Not
 * CONNECTOR_PROVIDERS (integrations/google-oauth.ts), which lists only the live connectors.
 */
export const GOOGLE_INTEGRATION_PROVIDER: Readonly<Record<IntegrationProvider, boolean>> = {
  gmail: true,
  gcal: true,
  gdrive: true,
  google_photos: true,
  google_classroom: true,
  outlook: false,
  apple_cal: false,
  icloud_photos: false,
  stripe: false,
  twilio: false,
  cra: false,
  esdc: false,
  pediatric_portal: false,
  brightwheel: false,
  himama: false,
};

const GOOGLE_PROVIDERS = (Object.keys(GOOGLE_INTEGRATION_PROVIDER) as IntegrationProvider[]).filter(
  (provider) => GOOGLE_INTEGRATION_PROVIDER[provider],
);

const minted = new WeakSet<object>();

export class ProviderClearanceError extends Error {
  constructor() {
    super('a transport was called without a minted ProviderClearance for that provider');
    this.name = 'ProviderClearanceError';
  }
}

function mint(provider: string, basis: ProviderClearance['basis']): ClearanceDecision {
  const clearance = Object.freeze({ provider, basis }) as ProviderClearance;
  minted.add(clearance);
  return { cleared: clearance };
}

function refuse(stage: string, refusal: ClearanceRefusal, provider: string): ClearanceDecision {
  console.warn({ stage, refusal, provider }, `${stage}: provider refused; Anthropic runs`);
  return { refused: refusal };
}

/** The audit verb saveConnection writes, in the same transaction as the integrations row
 * (integrations/store.ts AUDIT_CONNECTED, not exported). The pglite test drives the real
 * saveConnection, so a rename there turns it red. */
const GOOGLE_CONNECT_VERB = 'integration_connected' satisfies AuditVerb;

async function familyHasGoogleRow(database: Database, familyId: string): Promise<boolean> {
  const providers = sql.join(
    GOOGLE_PROVIDERS.map((provider) => sql`${provider}`),
    sql`, `,
  );
  const result = (await database.execute(
    sql`select 1 where exists (
          select 1 from integrations where family_id = ${familyId} and provider in (${providers})
        ) or exists (
          select 1 from audit_log
          where family_id = ${familyId} and action_taken = ${GOOGLE_CONNECT_VERB}
            and after ->> 'provider' in (${providers})
        )`,
  )) as unknown;
  // postgres-js returns the rows as an array; pglite wraps them in `{ rows }`. Anything
  // else is unreadable, and unreadable must refuse rather than clear.
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) throw new Error('integrations witness: unrecognised result shape');
  return rows.length > 0;
}

/**
 * Whether `provider` may receive `origin`. A provider on {@link GOOGLE_CONTENT_PROVIDERS}
 * may receive declared Google content and the state of a family that has or had Google.
 * Any other provider is refused for that content. Parent text is the parent's own words
 * and clears for every provider. An unproven origin, and a witness that cannot be read,
 * refuse for every provider.
 */
export async function clearForProvider(
  origin: InputOrigin,
  provider: string,
  stage: string,
): Promise<ClearanceDecision> {
  const allowed = googleContentProviderAllowed(provider);
  switch (origin.kind) {
    case 'parent_text':
      return mint(provider, 'parent_text');
    case 'google':
      return allowed
        ? mint(provider, 'allowlisted_provider')
        : refuse(stage, 'google_derived_input', provider);
    case 'unproven':
      return refuse(stage, 'origin_unproven', provider);
    case 'family_state': {
      let hasGoogle: boolean;
      try {
        hasGoogle = await familyHasGoogleRow(origin.database, origin.familyId);
      } catch {
        return refuse(stage, 'origin_unreadable', provider);
      }
      if (!hasGoogle) return mint(provider, 'family_without_google');
      return allowed
        ? mint(provider, 'allowlisted_provider')
        : refuse(stage, 'family_has_google_connection', provider);
    }
  }
}

/** Throws {@link ProviderClearanceError} unless `clearance` was minted by
 * {@link clearForProvider} for `provider` and has not been used yet. The check spends
 * the clearance, including when the provider does not match, so one token cannot be
 * offered to a second transport. */
export function assertClearance(clearance: ProviderClearance, provider: string): void {
  if (typeof clearance !== 'object' || clearance === null || !minted.has(clearance)) {
    throw new ProviderClearanceError();
  }
  minted.delete(clearance);
  if (clearance.provider !== provider) throw new ProviderClearanceError();
}
