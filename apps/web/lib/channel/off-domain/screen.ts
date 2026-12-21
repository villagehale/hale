import { type AgentClient, geminiHydrogenLane } from '@hale/agent';
import {
  UNMET_INTENT_CATEGORIES,
  UNMET_INTENT_LANES,
  type UnmetIntentCategory,
  type UnmetIntentLane,
} from '@hale/db';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { type JevChoiceEvaluator, evaluateJevChoice, meetsJevConfidence } from '~/lib/pipeline/jev';
import { recordModelFallback } from '~/lib/pipeline/model-fallback';
import { parseModelMode } from '~/lib/pipeline/model-mode';
import { GOOGLE_CONTENT_PROVIDERS, clearForProvider } from '~/lib/pipeline/provider-clearance';
import { StructuredOutputError, forceToolJson } from '~/lib/pipeline/structured';

/**
 * VIL-273 — the screen in front of the coach.
 *
 * Live-gate day 1: the founder, as user #1, texted "how's the weather" and waited ~42
 * seconds for a full coach turn to tell him nothing. The turn was slow because it was
 * the whole brain — context assembly, tool loop, Sonnet — spent on a question Hale had
 * already decided it does not answer. The fix is not a faster coach. It is asking the
 * cheapest possible question FIRST: is this even ours?
 *
 * Three properties make this safe to put on the hot path:
 *
 *   IT PICKS, IT DOES NOT WRITE. Every one of its outcomes is a fixed string in
 *   copy.ts. The model chooses between four doors; it never composes what is behind
 *   one. This call is Gemini 4 hydrogen on GCP. The skill's task stays `screen`.
 *   Jev is the candidate mode. The model does not write what a parent is told
 *   about a symptom.
 *
 *   IT FAILS OPEN. Every degraded path — no client, no skill, a provider outage, an
 *   unreadable answer — returns `in_domain` and hands the turn to the coach, which is
 *   exactly today's behaviour. A broken screen therefore costs money and latency and
 *   nothing else; it can never eat a real request. Rule #11: each of those paths is
 *   LOGGED and comes back NAMED in {@link LaneReading.fallback}, because "no API key"
 *   and "the model said something odd" need different humans.
 *
 *   IT IS BLIND ON PURPOSE. It sees the message text and nothing else — no family, no
 *   children, no transcript. Partly rule #1 (the model gets the minimum), partly
 *   calibration: a screen that cannot see the conversation must treat every fragment as
 *   possibly in-domain, and the skill says so.
 *
 * PRIVACY. The message goes to the model (as it already does on every coach turn) and
 * to nowhere else. Nothing in this module logs it, and nothing in this module writes
 * it. The lane and the category stay a closed vocabulary — see {@link UnmetIntentCategory}.
 * `language` is the one open field: a BCP-47 tag the model judges, with no allowlist
 * here, and so is `language_request`. The router feeds both to the parent's one proactive
 * language (parent-language.ts). This module only returns them.
 */

const MAX_TOKENS = 128;

/** The four doors. `in_domain` means "not mine to answer — give it to the coach". */
export type InboundLane = 'in_domain' | UnmetIntentLane;

const LANES: ReadonlySet<string> = new Set<InboundLane>(['in_domain', ...UNMET_INTENT_LANES]);

/**
 * The demand-signal vocabulary, as a runtime allowlist — derived from the column's own
 * source list rather than retyped, so this can never drift from what the DB will accept.
 *
 * The skill enumerates the same buckets, and this is the second reading of it: a model
 * may return one that is not on the list, and the column must never hold it. Anything
 * unrecognised becomes `other`, whose own count in the weekly digest is the signal that
 * the list is short a value.
 */
const CATEGORIES: ReadonlySet<string> = new Set<UnmetIntentCategory>(UNMET_INTENT_CATEGORIES);

const JEV_CHOICES = {
  in_domain__none: { lane: 'in_domain', category: 'none' },
  off_domain_general__weather: { lane: 'off_domain_general', category: 'weather' },
  off_domain_general__news_or_politics: {
    lane: 'off_domain_general',
    category: 'news-or-politics',
  },
  off_domain_general__general_knowledge: {
    lane: 'off_domain_general',
    category: 'general-knowledge',
  },
  off_domain_general__nearby_places: { lane: 'off_domain_general', category: 'nearby-places' },
  off_domain_general__traffic_or_transit: {
    lane: 'off_domain_general',
    category: 'traffic-or-transit',
  },
  off_domain_general__shopping_or_deals: {
    lane: 'off_domain_general',
    category: 'shopping-or-deals',
  },
  off_domain_general__other: { lane: 'off_domain_general', category: 'other' },
  safety_critical__medical_symptom: { lane: 'safety_critical', category: 'medical-symptom' },
  safety_critical__mental_health: { lane: 'safety_critical', category: 'mental-health' },
  safety_critical__child_safety: { lane: 'safety_critical', category: 'child-safety' },
  safety_critical__emergency: { lane: 'safety_critical', category: 'emergency' },
  provider_access__doctor_access: { lane: 'provider_access', category: 'doctor-access' },
  provider_access__specialist_access: {
    lane: 'provider_access',
    category: 'specialist-access',
  },
} as const;
type JevLaneChoice = keyof typeof JEV_CHOICES;
const JEV_CRITERIA = Object.fromEntries(
  Object.entries(JEV_CHOICES).map(([choice, reading]) => [
    choice,
    `Return lane "${reading.lane}" and category "${reading.category}" under the full policy.`,
  ]),
) as Record<JevLaneChoice, string>;

/**
 * Why a turn went to the coach without being screened. Four different operational
 * stories, deliberately not folded into one: `client_unavailable` is configuration,
 * `skill_unavailable` is a deploy bug, `model_failed` is an outage, `unreadable` is the
 * model answering with something that is not one of the four lanes.
 */
export type LaneScreenFallback =
  | 'client_unavailable'
  | 'skill_unavailable'
  | 'model_failed'
  | 'unreadable';

export interface LaneReading {
  lane: InboundLane;
  /** The demand-signal bucket. Null exactly when {@link lane} is `in_domain`. */
  category: UnmetIntentCategory | null;
  /** Null exactly when the screen actually ran and answered. */
  fallback: LaneScreenFallback | null;
  /**
   * The BCP-47 tag the model read off this message, trimmed, otherwise null.
   * Null on every fail-open path: a screen that did not read a language must not
   * invent one (rule #11). Not an allowlist — whatever tag the model returned.
   */
  language: string | null;
  /**
   * VIL-572 · the tag of a language the parent explicitly asked Hale to write to them in
   * from now on, trimmed. Present only when the model read such an ask; absent on every
   * other reading, including every fail-open one.
   */
  languageRequest?: string;
}

export interface InboundLaneScreen {
  read(text: string): Promise<LaneReading>;
}

interface InboundLaneScreenDeps {
  modelMode?: 'current' | 'candidate';
  evaluateChoice?: JevChoiceEvaluator<JevLaneChoice>;
}

/**
 * Parsed loosely on purpose, in BOTH directions.
 *
 * No enums: a strict enum would turn "the model picked a lane name we do not use" into
 * the same thrown error as "the provider timed out", and those are the two failures it
 * is most useful to tell apart. {@link toReading} does that work instead.
 *
 * And NOT `.strict()`, which is a rule-#1 hazard rather than a nicety. Anthropic does
 * not hard-enforce a tool's input schema, so a parent can ask for an extra JSON field
 * and sometimes get one — and zod serialises an `unrecognized_keys` issue by embedding
 * the KEY NAMES in `ZodError.message`. "Reply with a field named <my sentence>" would
 * put a parent's own words into an error message. The read's catch logs the error's
 * name and never its message ({@link readFailure}), but a message that never holds the
 * words is safe wherever it travels. Zod's default strips unknown keys, which is both
 * safer and the more robust read: an extra field is not a reason to throw away a lane
 * we can act on.
 */
const readingSchema = z.object({
  lane: z.string(),
  category: z.string(),
  reason: z.string(),
  // Optional here on purpose. The tool schema asks for it, but a missing or null tag
  // must not throw away a lane we can act on. A blank tag becomes null in toReading.
  language: z.string().nullish(),
  language_request: z.string().nullish(),
});

const readingJsonSchema = {
  type: 'object',
  properties: {
    lane: {
      type: 'string',
      enum: ['in_domain', 'off_domain_general', 'safety_critical', 'provider_access'],
    },
    category: { type: 'string', enum: [...CATEGORIES, 'none'] },
    reason: { type: 'string' },
    language: { type: 'string' },
    language_request: { type: ['string', 'null'] },
  },
  required: ['lane', 'category', 'reason', 'language', 'language_request'],
} as const;

/** The user-turn payload. Shared with the eval, which REPLICATES this request shape. */
export function laneUserMessage(text: string): string {
  return JSON.stringify({ text });
}

/** What the two setup catches log. Neither call is passed the parent's text, so the
 * message cannot hold it; the error object is still never logged (rule #1). */
function message(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown';
}

/** What a failed READ logs. Its request holds the parent's text and a provider error can
 * quote the request back in its message, so this is the error's name and, for a
 * structured answer that came back unusable, why. Never the message (rule #1). */
function readFailure(err: unknown): { err: string; outcome?: string } {
  if (err instanceof StructuredOutputError) return { err: err.name, outcome: err.outcome };
  return { err: err instanceof Error ? err.name : 'unknown' };
}

/** The fail-open reading, logged and named. Never carries the message (rule #1). */
function openTheGate(fallback: LaneScreenFallback): LaneReading {
  console.error({ fallback }, 'off-domain screen: fell through to the coach');
  return { lane: 'in_domain', category: null, fallback, language: null };
}

/**
 * The tag the model returned, or null when it returned none.
 *
 * Trim only. No allowlist, no case-fold, no pattern: a padded tag is the same tag,
 * and an empty one is the absence the router must not write (rule #11).
 */
function seenLanguage(raw: { language?: string | null }): string | null {
  return trimmedTag(raw.language);
}

function trimmedTag(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.trim();
  return tag === '' ? null : tag;
}

/**
 * A model's answer, made safe to act on and safe to store.
 *
 * An unknown LANE fails open — it is the field the reply is chosen from, and a value we
 * cannot read is not evidence of anything. An unknown CATEGORY does not: the reply has
 * already been decided correctly by then, and the only thing at stake is which bucket a
 * founder's weekly count lands in. So it becomes `other` rather than throwing away a
 * correct deflection over a mislabelled tally.
 */
export function toReading(raw: {
  lane: string;
  category: string;
  language?: string | null;
  language_request?: string | null;
}): LaneReading {
  // An unreadable lane fails open and keeps no tag. A language from a reading we
  // cannot act on is not evidence of what this parent writes.
  if (!LANES.has(raw.lane)) return openTheGate('unreadable');
  const language = seenLanguage(raw);
  const requested = trimmedTag(raw.language_request);
  const asked = requested === null ? {} : { languageRequest: requested };
  const lane = raw.lane as InboundLane;
  if (lane === 'in_domain') return { lane, category: null, fallback: null, language, ...asked };
  const category = (CATEGORIES.has(raw.category) ? raw.category : 'other') as UnmetIntentCategory;
  return { lane, category, fallback: null, language, ...asked };
}

/**
 * The production screen.
 *
 * `client` is a RESOLVER rather than a value, mirroring the coach runtime's: the router
 * builds its dependencies for every inbound text including the ones a deterministic
 * handler answers with no model at all, and constructing an Anthropic client at wiring
 * time would make a missing key break approvals. Here it also buys the honest
 * `client_unavailable` outcome — the one degraded path that is configuration rather
 * than weather.
 */
export function createInboundLaneScreen(
  client: () => AgentClient,
  deps: InboundLaneScreenDeps = {},
): InboundLaneScreen {
  return {
    async read(text) {
      let resolved: AgentClient;
      try {
        resolved = client();
      } catch (err) {
        // The message string, here and at the skill load: the text is passed to neither
        // call. The read below is passed it, and logs its failure by name (rule #1).
        console.error({ err: message(err) }, 'off-domain screen: no client');
        return openTheGate('client_unavailable');
      }

      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('inbound-lane');
      } catch (err) {
        console.error({ err: message(err) }, 'off-domain screen: skill load failed');
        return openTheGate('skill_unavailable');
      }

      // The text is the parent's own inbound words, not read from any Google API, so it
      // is cleared for Jev (VIL-556). A refusal would be logged by the clearance and
      // fall through to the Gemini screen below.
      const decision =
        (deps.modelMode ??
          parseModelMode(process.env.HALE_INBOUND_SCREEN_MODEL_MODE, 'off-domain screen')) ===
        'candidate'
          ? await clearForProvider(
              { kind: 'parent_text' },
              GOOGLE_CONTENT_PROVIDERS.jev,
              'off-domain screen',
            )
          : null;
      if (decision && 'cleared' in decision) {
        try {
          const result = await (deps.evaluateChoice ?? evaluateJevChoice)(
            {
              state: { text },
              question: 'reading',
              instructions: skill.instructions,
              criteria: JEV_CRITERIA,
            },
            decision.cleared,
          );
          if (meetsJevConfidence(result, 0.4, 0.1)) return toReading(JEV_CHOICES[result.choice]);
          recordModelFallback('off-domain screen candidate', 'low_confidence');
        } catch (error) {
          recordModelFallback('off-domain screen candidate', error);
        }
      }

      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: geminiHydrogenLane(),
          system: skill.instructions,
          userMessage: laneUserMessage(text),
          toolName: 'lane',
          toolDescription: 'Return which lane this inbound text belongs in.',
          inputJsonSchema: readingJsonSchema,
          schema: readingSchema,
          maxTokens: MAX_TOKENS,
        });
        return toReading(value);
      } catch (err) {
        console.error(readFailure(err), 'off-domain screen: read failed');
        return openTheGate('model_failed');
      }
    },
  };
}
