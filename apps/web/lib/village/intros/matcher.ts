import type { Municipality } from '@hale/db';
import { FAMILY_STAGES, type FamilyStage, deriveStage } from '@hale/types';
import { municipalitiesForFsa } from '~/lib/registration/fsa-municipalities';
import { type LatLng, coarseAreaKey, pointForCoarseArea, withinIntroRadius } from './distance';

/**
 * Village intros v1 — WHO gets paired with whom. Pure: no database, no clock of its
 * own, no sends. Everything this decides is decided from its arguments, so every rule
 * below is a test rather than an integration.
 *
 * MATCH QUALITY IS TWO FACTS: within the intro radius of each other (a coarse
 * centroid, not an FSA list — see distance.ts) and an overlapping child stage band.
 * {@link matchAreaKey} remains the review-count bucket; it does not decide a pair.
 * That is deliberately thin. A richer
 * score (interests, schedules, how chatty a parent is) needs data Hale would have to
 * infer about families who never asked to be scored, and the first version of a
 * cross-household disclosure is the wrong place to start inferring. Two families in the
 * same town with children the same age is a good enough reason for two parents to meet;
 * anything more is Hale's opinion.
 *
 * VIL-340 ADDED A RANK, NOT A THIRD FACT. Inside that radius the walk now prefers a
 * partner waiting on the same course (see {@link IntroCandidateFamily.classKeys}) over
 * the first eligible neighbour. It cannot widen who is eligible — the distance and the
 * shared band are both still required, and `pairedBefore` is still absolute — and nothing
 * either household is sent varies by it, which is what keeps a ranking signal from
 * becoming a disclosure. With no keys anywhere the pairing is the one this file made
 * before the signal existed.
 *
 * THE TEEN BAND IS EXCLUDED AT THE SOURCE (see {@link eligibleAnchorChildren}), which
 * is a deliberate narrowing of the spec. The card copy applies the child_name_level and
 * teen-redaction rules on top, so a teen's NAME could never reach a card either way —
 * but the existence of a 13+ child is still a fact about that child, and disclosing it
 * to another household is a third-party disclosure that Hale's parent-only consent
 * model does not cover (rule #1, rule #5's teen assent). The gate at the source is the
 * floor; the redaction in the copy is the backstop, exactly as the nudge sweep does it.
 */

/** A Canadian forward sortation area: letter, digit, letter. The ONLY locality grain
 * this feature matches on. */
const FSA_PATTERN = /^[A-Za-z]\d[A-Za-z]$/;

/**
 * The FSA in this value, or null when there is not one.
 *
 * `families.area_coarse` is NOT reliably an FSA: `deriveAreaCoarse` falls back to the
 * CITY when a family has no postal code, so half the column is "Toronto" and "North
 * York". Matching on a city would quietly turn "a Hale family near you" into "a Hale
 * family somewhere in a city of three million", which is a different product and a
 * worse one. Anything not FSA-shaped is refused here and the family is skipped by name.
 */
export function normalizeFsa(areaOrPostal: string | null): string | null {
  if (!areaOrPostal) return null;
  const compact = areaOrPostal.replace(/\s+/g, '');
  const head = compact.slice(0, 3);
  return FSA_PATTERN.test(head) ? head.toUpperCase() : null;
}

/**
 * The municipality an FSA can be attributed to with confidence, or null when it cannot —
 * which is the answer for most of Canada and the answer this feature is built to be safe
 * under.
 *
 * TORONTO IS DELIBERATELY NULL. Every M FSA is the City of Toronto, so widening to the
 * municipality would put three million people in one bucket and turn "a Hale family near
 * you" into "a Hale family in your city" — the same collapse the city-fallback refusal in
 * {@link normalizeFsa} exists to prevent, arriving by a different door. Toronto stays
 * FSA-exact, and an FSA is the right grain there: M4K alone is a walkable neighbourhood.
 *
 * A STRADDLING FSA IS ALSO NULL. Thornhill's L3T and L4J are recorded as spanning Markham
 * and Vaughan because the boundary runs down Yonge Street and postal walks are not
 * published at parcel level. "Probably Markham" is a guess, and a guess is not a radius.
 */
function confidentMunicipality(fsa: string): Municipality | null {
  if (fsa.startsWith('M')) return null;
  const municipalities = municipalitiesForFsa(fsa);
  return municipalities.length === 1 ? (municipalities[0] as Municipality) : null;
}

/**
 * The review-count bucket for an FSA: the municipality where the hint names exactly one,
 * otherwise the FSA itself. Village intros do not pair on this (they pair by distance).
 * Review counts still pool a town's families under one key, which is why Toronto stays
 * FSA-exact here and a straddling code stays its own FSA: a guessed town would pool the
 * wrong households.
 *
 * The returned key is compared, never parsed. A municipality slug (`halton_hills`) cannot
 * collide with an FSA (`L7G`) — different alphabet, different shape.
 *
 * Expects an FSA already through {@link normalizeFsa}.
 */
export function matchAreaKey(fsa: string): string {
  return confidentMunicipality(fsa) ?? fsa;
}

export interface IntroCandidateChild {
  id: string;
  dateOfBirth: string;
}

export interface IntroCandidateFamily {
  familyId: string;
  parentUserId: string;
  /** As stored — `families.area_coarse` or the postal code. Normalized here, not by the
   * caller, so no caller can pass a city in by mistake. An FSA or a ZIP5. */
  fsa: string | null;
  /** A coarse centroid the caller already has. Absent: the checked-in table. Null: no
   * point, and the family is skipped rather than placed by the FSA list. */
  point?: LatLng | null;
  children: readonly IntroCandidateChild[];
  /** The live courses this family is waiting on, as opaque `host:courseId` keys the
   * caller derived. COMPARED, NEVER PARSED — the same discipline {@link matchAreaKey}
   * keeps, and the reason a key can be a ranking input without being a disclosure: this
   * file cannot name a course even to itself. Empty is the ordinary case. */
  classKeys: ReadonlySet<string>;
}

export interface AnchorChild {
  id: string;
  stage: FamilyStage;
}

/**
 * The children a proposal may be worded around: the family's UNDER-13s, with their
 * stage derived LIVE from the date of birth so the gate cannot go stale on a birthday.
 */
export function eligibleAnchorChildren(
  children: readonly IntroCandidateChild[],
  now: Date,
): AnchorChild[] {
  const eligible: AnchorChild[] = [];
  for (const child of children) {
    const stage = deriveStage(child.dateOfBirth, now);
    if (stage === 'teenager') continue;
    eligible.push({ id: child.id, stage });
  }
  return eligible;
}

/**
 * Why a family that opted in still was not paired. An enum, never free text: it is
 * counted and logged, so it must be safe to emit and stable to aggregate on.
 *
 * A MISSING EMAIL OR NAME IS NO LONGER ONE OF THESE, and removing them is the fix rather
 * than a relaxation of it. Both used to be checked here, which put a HANDOFF-time
 * requirement at MATCH time — the one place in the loop where it could only ever be a
 * silent skip. The lived consequence: two families near each other were each texted "want
 * me to introduce you?", both replied YES INTROS, and then nothing happened to either of
 * them, ever, because neither had an address Hale had ever asked for. A counter ticked in
 * a cron log and two parents were left waiting.
 *
 * The card needs neither fact — see {@link coarseCard}, which takes a stage word and the
 * recipient's own child. Only the handoff does, and the handoff is a moment Hale is
 * talking to both parents anyway, so it can just ASK (run.ts, requestIdentity). Checking
 * at the point where a question is possible is what turns a dead end into a conversation.
 */
export type IntroSkipReason = 'no_fsa' | 'no_point' | 'no_matchable_child';

/**
 * WHY this pair was preferred over the next eligible one. Provenance, not a disclosure:
 * nothing either household is ever sent varies by it, and no surface downstream reads it
 * except the proposal audit row.
 */
export type IntroMatchSignal = 'same_class' | 'same_area';

export interface IntroPairing {
  familyAId: string;
  familyBId: string;
  familyAChildId: string;
  familyBChildId: string;
  /** Family A's own coarse area — where the pair is anchored, NOT a claim that both
   * households are in it. The two codes are {@link IntroPairing.nearKeys}. */
  fsa: string;
  /** Both households' coarse keys, sorted. The anchor search uses these, not a
   * municipality's FSA list. */
  nearKeys: readonly string[];
  stage: FamilyStage;
  signal: IntroMatchSignal;
}

export interface IntroSkip {
  familyId: string;
  reason: IntroSkipReason;
}

export interface MatchIntroPairsInput {
  /** Every family that has opted in to discoverability. Consent is the CALLER's read
   * (it is a ledger query); everything else about eligibility is decided here. */
  families: readonly IntroCandidateFamily[];
  /** Families already carrying an open proposal. One open question at a time: a parent
   * holding two "want an intro?" texts cannot tell which one a bare YES INTRO answers. */
  familiesWithOpenProposal: ReadonlySet<string>;
  /** Pairs that have been proposed before, as {@link pairKey}. A pair is never
   * re-proposed — not after a decline, not after an expiry, not after a completed
   * intro. Asking twice is how a "no" becomes nagging. */
  pairedBefore: ReadonlySet<string>;
  now: Date;
}

export interface MatchIntroPairsResult {
  pairings: IntroPairing[];
  skipped: IntroSkip[];
}

/** The canonical identity of an unordered pair. Id-ordered, so the same two families
 * produce the same key whichever way round they are read. */
export function pairKey(familyIdA: string, familyIdB: string): string {
  return familyIdA < familyIdB ? `${familyIdA}:${familyIdB}` : `${familyIdB}:${familyIdA}`;
}

interface Ready {
  familyId: string;
  /** This family's OWN coarse area. Across a town the two sides differ. */
  fsa: string;
  point: LatLng;
  /** Anchor children grouped by band, each already in oldest-first order. */
  byStage: Map<FamilyStage, AnchorChild[]>;
  classKeys: ReadonlySet<string>;
}

function sharesClassKey(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const key of left) if (right.has(key)) return true;
  return false;
}

/**
 * The pairs to create this run, plus every family that was considered and left out.
 *
 * ONE NEW PROPOSAL PER FAMILY PER RUN, and one open proposal at a time. In a locality
 * with three opted-in families that is one pair now and the third family next week —
 * which is the right shape even at scale, because an intro is a thing a parent does, not
 * a feed they scroll.
 *
 * Deterministic throughout: areas and families are walked in sorted order, bands in
 * childhood order, children oldest-first. The same input produces the same pairing, so
 * a re-run of the sweep cannot shuffle who gets matched with whom.
 */
export function matchIntroPairs(input: MatchIntroPairsInput): MatchIntroPairsResult {
  const skipped: IntroSkip[] = [];
  const ready: Ready[] = [];

  for (const family of [...input.families].sort((a, b) => a.familyId.localeCompare(b.familyId))) {
    const fsa = coarseAreaKey(family.fsa);
    if (fsa === null) {
      skipped.push({ familyId: family.familyId, reason: 'no_fsa' });
      continue;
    }
    const point = family.point === undefined ? pointForCoarseArea(fsa) : family.point;
    if (point === null) {
      skipped.push({ familyId: family.familyId, reason: 'no_point' });
      continue;
    }
    const anchors = eligibleAnchorChildren(family.children, input.now);
    if (anchors.length === 0) {
      skipped.push({ familyId: family.familyId, reason: 'no_matchable_child' });
      continue;
    }
    // Already open? Not a skip REASON — the family is fine, it is just busy — so it is
    // dropped from the pool without being reported as ineligible.
    if (input.familiesWithOpenProposal.has(family.familyId)) continue;

    const byStage = new Map<FamilyStage, AnchorChild[]>();
    for (const anchor of anchors) {
      const bucket = byStage.get(anchor.stage);
      if (bucket) bucket.push(anchor);
      else byStage.set(anchor.stage, [anchor]);
    }
    // Oldest first inside each band, then by id — a stable anchor so re-running the
    // matcher on the same family cannot word the card around a different child.
    const order = new Map(family.children.map((child, i) => [child.id, i]));
    for (const bucket of byStage.values()) {
      bucket.sort((a, b) => {
        const dobA = family.children[order.get(a.id) as number]?.dateOfBirth ?? '';
        const dobB = family.children[order.get(b.id) as number]?.dateOfBirth ?? '';
        return dobA === dobB ? a.id.localeCompare(b.id) : dobA.localeCompare(dobB);
      });
    }

    ready.push({
      familyId: family.familyId,
      fsa,
      point,
      byStage,
      classKeys: family.classKeys,
    });
  }

  const pairings: IntroPairing[] = [];
  const taken = new Set<string>();

  for (let i = 0; i < ready.length; i += 1) {
    const left = ready[i] as Ready;
    if (taken.has(left.familyId)) continue;
    // CHOOSE, don't first-fit. Distance and the shared band decide WHO may be paired;
    // the walk below only decides which eligible partner is taken first, and it prefers
    // one waiting on the same course.
    let chosen: { right: Ready; stage: FamilyStage; signal: IntroMatchSignal } | null = null;
    for (let j = i + 1; j < ready.length; j += 1) {
      const right = ready[j] as Ready;
      if (taken.has(right.familyId)) continue;
      if (!withinIntroRadius(left.point, right.point)) continue;
      if (input.pairedBefore.has(pairKey(left.familyId, right.familyId))) continue;

      const stage = FAMILY_STAGES.find((s) => left.byStage.has(s) && right.byStage.has(s));
      if (!stage) continue;

      if (sharesClassKey(left.classKeys, right.classKeys)) {
        chosen = { right, stage, signal: 'same_class' };
        break;
      }
      // The first eligible partner in id order — today's choice, kept as the fallback so
      // a pool with no keys in it pairs exactly as it did before this signal existed.
      chosen ??= { right, stage, signal: 'same_area' };
    }
    if (chosen === null) continue;

    const { right, stage, signal } = chosen;
    const [a, b] =
      left.familyId < right.familyId ? ([left, right] as const) : ([right, left] as const);
    const nearKeys = [a.fsa, b.fsa].filter((key, index, all) => all.indexOf(key) === index).sort();
    pairings.push({
      familyAId: a.familyId,
      familyBId: b.familyId,
      familyAChildId: (a.byStage.get(stage) as AnchorChild[])[0]?.id as string,
      familyBChildId: (b.byStage.get(stage) as AnchorChild[])[0]?.id as string,
      fsa: a.fsa,
      nearKeys,
      stage,
      signal,
    });
    taken.add(left.familyId);
    taken.add(right.familyId);
  }

  return { pairings, skipped };
}
