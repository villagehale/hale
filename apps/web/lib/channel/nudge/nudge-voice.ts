import { z } from 'zod';
import { townLabel } from '~/lib/channel/intake/radar-voice';
import { firstJsonObject } from '~/lib/loop/voice/compose';
import type { Nudge, WeekdayCareAsk } from './nudge-decide';

/**
 * VIL-239 · M4 — the facts and the parse the nudge writer uses.
 *
 * The model writes only WORDS. Every fact — the town, the open time, the venue, the
 * day, the kids' names, the weather claim — is injected by DECIDE, and the composed
 * message is checked back against those facts before it is allowed near a parent. A
 * message that invents a venue Hale never found is discarded, and nothing is sent.
 *
 * This message is UNSOLICITED. The opt-out line (lib/channel/opt-out.ts) is not the
 * model's to write — a composed message that includes it is rejected. The sender no
 * longer appends it (founder decision, 2026-10-01). The writer that calls the model
 * lives in model-only.ts.
 */

export const VOICE_MAX_TOKENS = 300;

export interface NudgeVoice {
  message: string;
}

/**
 * The nudge kinds a MODEL may write words for. Health-admin checkpoints (VIL-243 · M8)
 * are excluded by construction rather than by a runtime check: their copy is static so
 * a human can review once and know what every family receives, and excluding them from
 * this type means a future voice path cannot quietly start composing them.
 *
 * VIL-360's weekday-care ASK is excluded for the sharper version of that reason. It
 * opens a standing question whose answer is read by a deterministic grammar and written
 * as a durable fact, so the exact words have to be the ones that grammar was written
 * against — and this skill's own contract forbids it anyway ("Never write a question").
 * The weekday FIND is voiced like any other offer; it asks nothing.
 */
export type VoicedNudge = Exclude<Nudge, WeekdayCareAsk>;

/** Voice fields ONLY, strict: an unknown or extra top-level key fails the parse and
 * the writer sends nothing. */
const nudgeVoiceSchema = z.object({ message: z.string() }).strict();

/**
 * What the model is handed: the nudge's FACTS, and nothing else. No candidate uuid, no
 * internal municipality token. `kind` rides along because the two shapes want
 * different emphasis — a deadline is urgent, a weekend swap is an offer — and the
 * skill needs to know which one it is holding.
 */
export function nudgeVoiceContext(nudge: VoicedNudge): unknown {
  if (nudge.kind === 'registration') {
    return {
      kind: nudge.kind,
      town: townLabel(nudge.windowRef.municipality),
      cycle: nudge.windowRef.cycleLabel,
      opensAtLocal: nudge.opensAtLocal,
      kidNames: nudge.kidNames,
      residentNote: nudge.residentNote,
      ageApproximate: nudge.ageApproximate,
    };
  }
  if (nudge.kind === 'empty_saturday') {
    return {
      kind: nudge.kind,
      kidName: nudge.kidName,
      what: nudge.title,
      where: nudge.venueName,
      when: nudge.whenLabel,
      day: nudge.saturday,
    };
  }
  if (nudge.kind === 'weekday_dropin') {
    // NO TIME OF DAY. The candidate row the decide read carries no clock time (the
    // reader does not select `summary`), so `day` is the only time-shaped fact there
    // is, and the skill's rule is to reuse the one it was given or say nothing.
    return {
      kind: nudge.kind,
      what: nudge.candidateRef.title,
      where: nudge.candidateRef.venueName,
      day: nudge.weekday,
      kidNames: nudge.kidNames,
    };
  }
  return {
    kind: nudge.kind,
    what: nudge.candidateRef.title,
    where: nudge.candidateRef.venueName,
    day: nudge.day,
    kidNames: nudge.kidNames,
    weatherFact: nudge.weatherFact,
    whyFacts: nudge.whyFacts,
  };
}

/** Every renderable fact, for the invented-fact lint. */
export function nudgeFactSlots(nudge: VoicedNudge): string[] {
  if (nudge.kind === 'registration') {
    const slots = [
      townLabel(nudge.windowRef.municipality),
      nudge.windowRef.cycleLabel,
      nudge.opensAtLocal,
      ...nudge.kidNames,
    ];
    if (nudge.residentNote) slots.push(nudge.residentNote);
    return slots;
  }
  if (nudge.kind === 'empty_saturday') {
    const slots = [nudge.title, nudge.kidName, nudge.saturday];
    if (nudge.venueName) slots.push(nudge.venueName);
    if (nudge.whenLabel) slots.push(nudge.whenLabel);
    return slots;
  }
  if (nudge.kind === 'weekday_dropin') {
    const slots = [nudge.candidateRef.title, nudge.weekday, ...nudge.kidNames];
    if (nudge.candidateRef.venueName) slots.push(nudge.candidateRef.venueName);
    return slots;
  }
  const slots = [
    nudge.candidateRef.title,
    nudge.day,
    nudge.weatherFact,
    ...nudge.kidNames,
    ...nudge.whyFacts,
  ];
  if (nudge.candidateRef.venueName) slots.push(nudge.candidateRef.venueName);
  return slots;
}

/** Every user-facing string in the voice, for the lint. */
export function nudgeVoiceStrings(voice: NudgeVoice): string[] {
  return [voice.message];
}

/** Parse the model's JSON answer into a typed voice, or null when unusable. */
export function parseNudgeVoiceAnswer(answer: string | null): NudgeVoice | null {
  if (!answer) return null;
  const json = firstJsonObject(answer);
  if (!json) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = nudgeVoiceSchema.safeParse(value);
  if (!parsed.success || parsed.data.message.trim().length === 0) return null;
  return parsed.data;
}

/** Append the session URL when the draft does not already carry it. */
export function withActivityLink(message: string, url: string | null): string {
  if (url === null || message.includes(url)) return message;
  return `${message} ${url}`;
}

/**
 * The weekday-care ask skill. The writer in model-only.ts loads it; this file only
 * names it, so the skill and the voice contract stay one place.
 */
export const WEEKDAY_ASK_SKILL = 'weekday-care-ask';
