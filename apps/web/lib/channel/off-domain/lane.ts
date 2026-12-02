import type { AgentClient } from '@hale/agent';
import { type Database, type UnmetIntentCategory, type UnmetIntentLane, schema } from '@hale/db';
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import type { HealthPlace } from '~/lib/channel/health-line';
import type { ReplyLanguage } from '~/lib/channel/language';
import { SENT_STATUSES } from '~/lib/channel/ledger';
import { familySpeechLanguage } from '~/lib/channel/linq/family-outbound';
import { isUndefinedTable } from '~/lib/channel/linq/roster';
import { readFamilyTimezone } from '~/lib/dashboard/trail-query';
import { type CrisisReplyMark, noteCrisisReplyLeaving } from '~/lib/monitoring/failure-page';
import {
  type FamilyFacts,
  type FamilyPlace,
  type GeneralAnswerComposer,
  type GeneralAnswerFallback,
  type GeneralAnswerOutcome,
  type PendingAsk,
  createGeneralAnswer,
  generalAnswerSearchEnabled,
  localDate,
} from './answer';
import { safetyDoorFor } from './answer-request';
import { referralReply } from './copy';
import { type MedicalComposer, type MedicalReplySource, createMedicalComposer } from './medical';
import { type Moment, type MomentWriter, createMomentReply } from './moment-reply';
import { MOMENTS, type MomentPlace, UNKNOWN_MOMENT_PLACE } from './moment-request';
import { readFamilyPlace, readHealthPlace } from './place';
import {
  type InboundLaneScreen,
  type LaneReading,
  type LaneScreenFallback,
  createInboundLaneScreen,
} from './screen';

/**
 * VIL-273 — the off-domain capability lane, end to end minus the sending.
 *
 * Three kinds of text have an answer that the full coach turn does not improve: a
 * question about the world, a question about a symptom, and a parent trying to get a
 * doctor. This module turns one inbound message into whichever of those it is, the
 * answer that ends it, and a countable demand signal — and the router does the rest.
 *
 * BOUNDARY V3 (founder-locked 2026-08-11) moved ONE of those three. The quiet-operator
 * promise governs OUTBOUND: Hale never starts the chatter. Inbound it had been applied
 * too widely, and a parent who asked who the best striker is got charm and a closed
 * door — which reads as a product that CANNOT rather than one that chooses not to. So
 * `off_domain_general` now composes one brief, honest answer (see answer.ts) and stops
 * there. A symptom is answered by the medical composer. Child health, a crisis, and a
 * physical emergency stop that ordinary answer and a model writes the reply
 * (moment-reply.ts). A parent hunting a paediatrician still gets Health Care Connect
 * from copy.ts, untouched by any model. The provider door later grew a SECOND fixed line for the
 * classes Ontario books directly (eye care today) — still copy.ts, still no model, and
 * see the branch below for why the registry answer was wrong for those.
 *
 * WHY `status: 'deflected'` KEPT ITS NAME. It is the router's outcome enum and the
 * founder's X1 log taxonomy — it means "this lane finished the turn, no coach was
 * woken", which is still exactly what happened. What the parent actually received is
 * carried honestly beside it in {@link OffDomainVerdict.replySource}, and renaming a
 * logged enum to describe one of its three branches would cost the weekly counts their
 * history for no reader's benefit.
 *
 * WHY THE SIGNAL LIVES HERE AND NOT IN THE ROUTER. This lane is where Hale learns what
 * parents bring it that its own job does not cover, and the ONE thing worth knowing is
 * what was asked. Recording that is not the router's business (it deals in threads,
 * ledgers and audit rows); it is the last step of the lane's own decision. Keeping the
 * two in one call is also what makes the count trustworthy: there is no path that
 * answers off-domain without producing a signal, because it is the same return value —
 * and that stayed true through the flip, so the digest keeps counting (the bucket now
 * reads "questions parents ask us", which is if anything the more useful signal).
 *
 * Rule #11 all the way down. The screen's degraded paths come back NAMED
 * ({@link LaneScreenFallback}), the composer's come back NAMED
 * ({@link GeneralAnswerFallback}) and ride out in `replySource`, the record's outcome
 * comes back NAMED ({@link UnmetSignalOutcome}), and none of them can be silent. A
 * signal that failed to write must never cost a parent their reply, so the write is
 * best-effort and says so out loud rather than throwing.
 */

/** Whether the demand signal actually landed. `not_recorded` is a real, countable
 * outcome — the deflection still went out, and the founder's weekly count is short one
 * row that the log line accounts for. `not_applicable` is the medical-symptom answer
 * lane: Hale ANSWERED it, so it was never an unmet intent and no row was written
 * (founder-locked 2026-08-17) — named rather than faked as a failed write (rule #11). It
 * is also a parent's reply to a question Hale left open: that question was counted when
 * it was first asked, and its answer ("Toronto") is not a second one. */
export type UnmetSignalOutcome = 'recorded' | 'not_recorded' | 'not_applicable';

/**
 * Where the words that went out came from. `fixed` is a provider-door line in copy.ts
 * (or the medical lane's last-resort moment reply, stamped on the medical column);
 * `composed` is a model-written reply, including a moment reply; `web_grounded` is the
 * medical-symptom answer, searched and composed; anything else is a
 * {@link GeneralAnswerFallback} naming why the general composer could not run. The
 * could-not-answer words are still a moment reply (rule #11).
 */
export type ReplySource = 'fixed' | 'composed' | 'web_grounded' | GeneralAnswerFallback;

export type OffDomainVerdict =
  /** Hale's job. The turn continues to the coach exactly as it did before this stage
   * existed — carrying WHY, when the screen could not run (rule #11).
   * `language` is present only when the screen read a tag. */
  | {
      status: 'in_domain';
      fallback: LaneScreenFallback | null;
      language?: string;
      /** VIL-572 · a language the parent explicitly asked for. Omitted otherwise. */
      languageRequest?: string;
    }
  /** The lane finished the turn itself. See the module note on why this kept its name
   * now that one of the three branches is an answer rather than a refusal. */
  | {
      status: 'deflected';
      lane: UnmetIntentLane;
      category: UnmetIntentCategory;
      reply: string;
      replySource: ReplySource;
      /** The BCP-47 tag the screen read, when it read one. Omitted otherwise. */
      language?: string;
      /** VIL-572 · a language the parent explicitly asked for. Omitted otherwise. */
      languageRequest?: string;
      /**
       * The medical lane's own outcome, for the router to stamp on the reply it sends —
       * and null on every other branch, which is what MARKS a sent row as a medical
       * answer at all (migration 0090).
       *
       * Carried explicitly rather than narrowed out of `replySource` downstream. Both
       * fixed doors and the general answer's safety fallback also say `fixed`, so a
       * reader deriving this from the source alone would count a provider-access door as
       * a medical failure — in the one row of the founder scorecard that must never be
       * wrong in that direction.
       */
      medicalSource: MedicalReplySource | null;
      signal: UnmetSignalOutcome;
      /**
       * The question this reply left open, for the router to keep beside the reply's own
       * ledger row ({@link settlePendingAsks}), or null. Only a lit general answer ever
       * sets it.
       */
      pendingAsk: PendingAsk | null;
      /** This reply answers a crisis ({@link crisisMarkingLane}): the router marks it
       * answered once the transport accepted it, and never before (VIL-602). */
      crisisReply?: true;
      /** This reply is a safety moment the lane wrote ({@link crisisMarkingLane}): someone
       * hurt, ill, in danger or in crisis. Every crisis reply is one. The router sends it
       * as a plain bubble and never asks for an iMessage effect on it. */
      safetyReply?: true;
    }
  /** The moment reply could not be written. Nothing preset goes out, and the ordinary
   * answer does not resume. */
  | {
      status: 'unwritten';
      moment: Moment;
      reason: string;
      lane: UnmetIntentLane;
      category: UnmetIntentCategory;
    };

/**
 * The thread an inbound text arrived in: its own ledger row's channel and chat, and what
 * the door said about who else is in it.
 */
export interface InboundThread {
  channel: schema.ChannelMessageRow['channel'];
  /** The provider's id for the chat, on a channel that has chats. */
  providerChatId: string | null;
  /**
   * The door's own group bit. `undefined` is a job that does not say: one queued before
   * the door carried the bit, one the reconciler re-drove from the row, an email. Unknown
   * is not a 1:1 thread, and nothing that belongs to one parent is read for it.
   */
  inGroup: boolean | undefined;
}

/**
 * What the ledger holds for a pending ask. A question left open in ANOTHER thread is its
 * own answer, not `none` (rule #11): the parent has one, and this is not where it was
 * asked.
 */
export type PendingAskRead =
  | { status: 'open'; ask: PendingAsk }
  | { status: 'none' }
  | { status: 'other_thread' }
  /** The table the questions are kept in has not reached this database (migration 0167). */
  | { status: 'not_migrated' };

export interface OffDomainPorts {
  screen: InboundLaneScreen;
  /** Writes the one brief answer to a question about the world. Non-nullable (rule
   * #11): "no composer wired" is not a state this lane has — a composer that cannot run
   * says so by name. */
  answer: GeneralAnswerComposer;
  /** Writes the reply when the ordinary answer stops. Non-nullable (rule #11): its
   * absence would be a silent skip of a crisis, and an unwritten reply is named. */
  moment: MomentWriter;
  /** Today's date where this family is, as the general answer is told it. The date is
   * what travels on; the timezone it was read in does not. The composer asks for it,
   * after the fixed lines that need no date. */
  today(familyId: string): Promise<string>;
  /** This family's own city and country, or the named reason they cannot be given. Read
   * lazily like the date, and only by a lit general answer whose question turns on where
   * the family is. Non-nullable (rule #11): a place that is not known is an answer this
   * read gives by name, not a reader that is missing. */
  place(familyId: string): Promise<FamilyPlace>;
  /** The country, and for Canada the province, that picks the health line a medical
   * answer and the provider door may name (VIL-589). Null is a family Hale cannot place,
   * which is answered as one outside Ontario. Read only in the parent's own thread. */
  healthPlace(familyId: string): Promise<HealthPlace | null>;
  /**
   * The question Hale's last word to this parent left open, when that word was said in
   * the thread this text arrived in. Read at most once a turn, after the screen, and only
   * while the general answer's search is lit. `asOf` is the turn's own clock: nothing this
   * turn sends while it works (the holding line) may close the ask the turn is about to
   * read.
   */
  pendingAsk(input: {
    familyId: string;
    parentUserId: string;
    channel: InboundThread['channel'];
    providerChatId: string | null;
    asOf: Date;
  }): Promise<PendingAskRead>;
  /** Answers a medical-symptom text: a web-grounded, coarse-age-aware reply with its own
   * triage, or a model-written child-health reply as a last resort. Non-nullable for the
   * same reason (rule #11) — its own failure modes are named inside it, never a missing
   * dependency. */
  medical: MedicalComposer;
  /** Stamps the inbound row with the lane + bucket. Never throws — see
   * {@link UnmetSignalOutcome}. */
  /** The family's stored language tag. Absent: the fixed provider lines do not guess one. */
  language?(familyId: string): Promise<ReplyLanguage | null>;
  recordUnmetIntent(input: {
    channelMessageId: string;
    familyId: string;
    lane: UnmetIntentLane;
    category: UnmetIntentCategory;
  }): Promise<UnmetSignalOutcome>;
}

export interface OffDomainLane {
  consider(input: {
    familyId: string;
    /** Whose text this is. A question Hale left open was put to one parent's phone. */
    parentUserId: string;
    channelMessageId: string;
    text: string;
    /** The turn's clock. */
    now: Date;
    /** Where the text arrived. A question Hale left open was asked in one thread, and a
     * family's home city is said only in the parent's own. */
    thread: InboundThread;
    /** Told what the screen read, the moment it has read it and before any lane runs: the
     * router's holding line is written in this text's language and never in front of a
     * safety lane. Absent, nothing is told, and a holding line stays withheld. */
    onScreened?(reading: LaneReading): void;
    /** E7. The screen's read of this same `text`, started earlier by {@link preread}.
     * Absent, the screen reads it here. Either way the read is the same call. */
    reading?: Promise<LaneReading>;
  }): Promise<OffDomainVerdict>;
  /**
   * E7. Start the screen's read of a text before the gates ahead of it have run, so the
   * read overlaps them. A pure model read: no row is stamped and no lane runs until
   * {@link consider} is given it. The read never rejects (a failed read opens the gate).
   */
  preread?(text: string): Promise<LaneReading>;
}

export function offDomainLane(ports: OffDomainPorts): OffDomainLane {
  return {
    preread(text) {
      return ports.screen.read(text);
    },
    async consider(input) {
      const family: FamilyFacts = {
        today: () => ports.today(input.familyId),
        place: () => homePlaceIn(input.thread, () => ports.place(input.familyId)),
      };
      // A group reply goes to everyone in it, so the province it names is not said there.
      const healthPlace = () =>
        input.thread.inGroup === false ? ports.healthPlace(input.familyId) : Promise.resolve(null);

      // THE SCREEN READS EVERY TEXT FIRST, a reply to a question Hale left open included.
      // The sanitizer that judges whether a text answers "which city?" is not a safety
      // screen: a reply that gives the city AND describes a symptom would be read as the
      // answer and composed as a general question, past the medical lane and both doors.
      const reading = await (input.reading ?? ports.screen.read(input.text));
      input.onScreened?.(reading);
      const inDomain = reading.lane === 'in_domain' || reading.category === null;

      // A REPLY TO A QUESTION HALE LEFT OPEN is considered only for a text the screen
      // would send to the coach or to the general answer. "Toronto" on its own is not a
      // question about the world, so the screen files it with the family's week, and the
      // open question is what makes it the general answer's turn. The composer judges
      // whether the text completes it; one that does not is routed below exactly as it
      // would be with nothing open. The demand signal is not written twice: the question
      // was counted on the text that first asked it.
      if (inDomain || reading.lane === 'off_domain_general') {
        const pending = await standingAsk(ports, input, reading.fallback);
        if (pending !== null) {
          const continued = await ports.answer.continueAsk(input.text, pending, family);
          if (continued.status !== 'unrelated') {
            const lined = await replyFor(ports, family, continued, input.text);
            if ('status' in lined) {
              return {
                status: 'unwritten',
                moment: lined.moment,
                reason: lined.reason,
                lane: 'off_domain_general',
                category: 'other',
              };
            }
            return withSeenLanguage(
              {
                status: 'deflected',
                lane: 'off_domain_general',
                category: 'other',
                ...lined,
                medicalSource: null,
                signal: 'not_applicable',
              },
              reading,
            );
          }
        }
      }

      if (reading.lane === 'in_domain' || reading.category === null) {
        return withSeenLanguage({ status: 'in_domain', fallback: reading.fallback }, reading);
      }
      const lane = reading.lane;

      // MEDICAL SYMPTOMS ARE ANSWERED NOW (founder-locked 2026-08-17). Hale composes a
      // web-grounded, coarse-age-aware reply with its own triage (medical.ts) — every word
      // model-generated. The last resort, when that answer cannot be written, is a moment
      // reply, not a preset line. It leaves by its own branch BEFORE the demand-signal
      // write: a question Hale answered is not an unmet intent, and its `signal` says
      // `not_applicable` rather than pretending a write was even attempted (rule #11).
      // Every OTHER safety_critical category stops the ordinary answer and a moment
      // reply is written below.
      if (lane === 'safety_critical' && reading.category === 'medical-symptom') {
        const { reply, replySource } = await ports.medical.answer(input.text, await healthPlace());
        return withSeenLanguage(
          {
            status: 'deflected',
            lane,
            category: reading.category,
            reply,
            replySource,
            medicalSource: replySource,
            signal: 'not_applicable',
            pendingAsk: null,
          },
          reading,
        );
      }

      // A safety reading stops the ordinary answer. The moment writer is woken for it,
      // and the general composer is not. The provider door is a TABLE keyed by service
      // (copy.ts referralReply), not a model and not a default. Ontario's answer to
      // "get me X" depends entirely on WHICH
      // X: a family doctor or paediatrician means the Health Care Connect registry, an
      // optometrist means no registry at all (you book one directly and OHIP pays), and a
      // paediatric dentist, an OT, a speech therapist or an audiologist mean none of the
      // above — Health Care Connect has never placed one. This door used to be a two-way
      // if/else whose DEFAULT was the registry, so every one of those got a line that was
      // not vague but WRONG (founder, live gate, 2026-08-13, on an optometrist). The
      // table's miss branch says so instead, which is a correct answer where a guessed
      // registry is a wasted phone call.
      // The stored tag picks an English or French template. Any other tag is the
      // coach's, not an English sentence guessed from the words. Only the
      // provider door reads it: a weather reply and a group thread do not.
      const language =
        lane === 'provider_access' && ports.language ? await ports.language(input.familyId) : null;
      const providerLine =
        lane === 'provider_access'
          ? await referralReply(input.text, language, await healthPlace())
          : null;
      if (lane === 'provider_access' && !providerLine) {
        return { status: 'in_domain', fallback: null };
      }
      const lined =
        lane === 'safety_critical'
          ? await momentDoor(ports, family, reading.category, input.text)
          : lane === 'provider_access'
            ? fixedLine(providerLine ?? '')
            : await replyFor(
                ports,
                family,
                await ports.answer.compose(input.text, family),
                input.text,
              );
      if ('status' in lined) {
        return {
          status: 'unwritten',
          moment: lined.moment,
          reason: lined.reason,
          lane,
          category: reading.category,
        };
      }
      const { reply, replySource, pendingAsk } = lined;

      const signal = await ports.recordUnmetIntent({
        channelMessageId: input.channelMessageId,
        familyId: input.familyId,
        lane,
        category: reading.category,
      });

      return withSeenLanguage(
        {
          status: 'deflected',
          lane,
          category: reading.category,
          reply,
          replySource,
          // Every branch below the medical one is a door Hale chose or an answer about the
          // world; none of them is a medical answer, and stamping one would put a
          // deliberate door in the safety row's fallback count.
          medicalSource: null,
          signal,
          pendingAsk,
        },
        reading,
      );
    },
  };
}

/** What the lane sends and what the router keeps beside it, or the named miss. */
type LaneReply =
  | {
      reply: string;
      replySource: ReplySource;
      pendingAsk: PendingAsk | null;
    }
  | { status: 'unwritten'; moment: Moment; reason: string };

/** One of the doors in copy.ts. It leaves no question open. */
function fixedLine(reply: string): LaneReply {
  return { reply, replySource: 'fixed', pendingAsk: null };
}

/** Country and province or state, or neither. A city is finer than this reply may see. */
async function coarseMomentPlace(family: FamilyFacts): Promise<MomentPlace> {
  const place = await family.place();
  if (place.status !== 'known') return UNKNOWN_MOMENT_PLACE;
  return { country: place.country, provinceOrState: place.provinceOrState ?? null };
}

/**
 * Put the screen's tag on the verdict only when there is one.
 *
 * Absent means the router writes nothing. A fail-open, a timeout, and the emergency
 * short-circuit never invent a language (rule #11).
 */
function withSeenLanguage(
  verdict: OffDomainVerdict,
  reading: Pick<LaneReading, 'language' | 'languageRequest'>,
): OffDomainVerdict {
  // An unwritten moment has no language field. The screen's tag is not invented onto it.
  if (verdict.status === 'unwritten') return verdict;
  const language = reading.language?.trim() ?? '';
  const requested = reading.languageRequest?.trim() ?? '';
  return {
    ...verdict,
    ...(language === '' ? {} : { language }),
    ...(requested === '' ? {} : { languageRequest: requested }),
  };
}

/**
 * A safety reading, whoever made it: the screen's, or the compose's of a text the
 * screen had filed as a question about the world. The kind picks the moment
 * ({@link safetyDoorFor}), so the two readings cannot send one text to two moments.
 * The ordinary answer is not written. The model writes this one, in the parent's
 * language, and may name the emergency or crisis help for the coarse place.
 */
async function momentDoor(
  ports: OffDomainPorts,
  family: FamilyFacts,
  category: UnmetIntentCategory,
  text: string,
): Promise<LaneReply> {
  const door = safetyDoorFor(category);
  const moment: Moment =
    door === 'mental_crisis'
      ? 'mental_crisis'
      : category === 'emergency'
        ? 'emergency'
        : 'child_health';
  return writeMoment(ports, family, text, moment, 'composed');
}

async function writeMoment(
  ports: OffDomainPorts,
  family: FamilyFacts,
  text: string,
  moment: Moment,
  replySource: ReplySource,
): Promise<LaneReply> {
  const written = await ports.moment.write(text, moment, await coarseMomentPlace(family));
  if (written.status === 'unwritten')
    return { status: 'unwritten', moment, reason: written.reason };
  return { reply: written.reply, replySource, pendingAsk: null };
}

const NO_PENDING_ASK = 'off-domain lane: no pending ask for this parent';
const NO_PENDING_ASK_KEPT = 'off-domain lane: the question this reply left open was not kept';

/**
 * The question Hale's last word to this parent left open in THIS thread, or null with
 * the reason named (rule #11). Nothing is read while the general answer's search is dark:
 * a dark lane leaves no question open, so there is nothing to find.
 *
 * Nothing is read either for a text the screen could not read (none of its doors saw it,
 * so it goes to the coach as a failed screen's always has), or for a thread the job does
 * not describe: the answer to a question asked in a parent's own chat must not go out to
 * a chat that may have other people in it.
 */
async function standingAsk(
  ports: OffDomainPorts,
  input: { familyId: string; parentUserId: string; now: Date; thread: InboundThread },
  screenFallback: LaneScreenFallback | null,
): Promise<PendingAsk | null> {
  if (!generalAnswerSearchEnabled()) return null;
  if (screenFallback !== null) {
    console.info({ pendingAsk: 'not_read', reason: 'screen_unavailable' }, NO_PENDING_ASK);
    return null;
  }
  if (input.thread.inGroup === undefined) {
    console.info({ pendingAsk: 'not_read', reason: 'thread_unknown' }, NO_PENDING_ASK);
    return null;
  }
  const pending = await ports.pendingAsk({
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    channel: input.thread.channel,
    providerChatId: input.thread.providerChatId,
    asOf: input.now,
  });
  if (pending.status !== 'open') {
    console.info({ pendingAsk: pending.status }, NO_PENDING_ASK);
    return null;
  }
  return pending.ask;
}

/**
 * The family's home city, for a thread it may be said in.
 *
 * A reply in a group goes to everyone in it, and a reply carries no household content
 * there (linq/group-audience.ts): answering "the weather tomorrow" for a city would tell
 * the thread where one family lives. So the place is read only in a thread the door said
 * is the parent's own. In a group, or when the job does not say, the port is not read at
 * all and the composer gets the reason by name, which is the turn it had before a place
 * existed: it asks which city.
 */
function homePlaceIn(
  thread: InboundThread,
  read: () => Promise<FamilyPlace>,
): Promise<FamilyPlace> {
  if (thread.inGroup === false) return read();
  return Promise.resolve({
    status: 'unknown',
    reason: thread.inGroup ? 'group_thread' : 'thread_unknown',
  });
}

/**
 * The general terminal: the composed answer, or a moment reply when it could not be
 * written.
 *
 * The failure branch says what actually happened rather than reciting a boundary,
 * because under v3 there is no boundary here to recite: the same question tomorrow
 * gets a real answer. The words are the model's, in the parent's language. An
 * unwritten moment reply is named and nothing preset goes out.
 */
async function replyFor(
  ports: OffDomainPorts,
  family: FamilyFacts,
  composed: GeneralAnswerOutcome,
  text: string,
): Promise<LaneReply> {
  if (composed.status === 'composed') {
    return {
      reply: composed.reply,
      replySource: 'composed',
      pendingAsk: composed.pendingAsk ?? null,
    };
  }
  if (composed.status === 'unwritten') {
    return { status: 'unwritten', moment: composed.moment, reason: composed.reason };
  }
  // A question about the world that turned out to describe someone hurt, ill or in
  // danger. The ordinary answer stops. The moment writer sends the reply.
  if (composed.status === 'safety') return momentDoor(ports, family, composed.kind, text);
  return writeMoment(ports, family, text, 'could_not_answer', composed.reason);
}

/**
 * The production read behind {@link OffDomainPorts.pendingAsk}.
 *
 * NO STATUS OF ITS OWN, the readiness and check-in asks' pattern: a question is open
 * while the reply that left it is Hale's last word to this parent, so "is it still
 * pending" is a read of the ledger and not a flag every other sender would have to
 * remember to clear. That also makes it one-shot by construction. Whatever answers the
 * parent's next text, the completed question or anything else, is a newer last word. The
 * question itself is in a table of its own beside that reply's row (migration 0167).
 *
 * PER PARENT, like those asks: it was put to one phone. A send that failed reached no
 * phone and is not a last word (SENT_STATUSES).
 *
 * AND PER THREAD. The last word is still Hale's last word to this parent ANYWHERE, so
 * the one-shot rule above holds across chats. But a question is open only to a text in
 * the thread it was asked in: the same channel and the same chat. A parent's next text
 * in a family or multi-family group must not complete a question from their own chat,
 * because the answer would go to the group.
 */
export function readPendingAsk(database: Database) {
  return async (input: {
    familyId: string;
    parentUserId: string;
    channel: InboundThread['channel'];
    providerChatId: string | null;
    asOf: Date;
  }): Promise<PendingAskRead> => {
    let last: {
      question: string | null;
      missing: string | null;
      channel: InboundThread['channel'];
      providerChatId: string | null;
    }[];
    try {
      last = await database
        .select({
          question: schema.channelPendingAsks.question,
          missing: schema.channelPendingAsks.missing,
          channel: schema.channelMessages.channel,
          providerChatId: schema.channelMessages.providerChatId,
        })
        .from(schema.channelMessages)
        .leftJoin(
          schema.channelPendingAsks,
          and(
            eq(schema.channelPendingAsks.channelMessageId, schema.channelMessages.id),
            eq(schema.channelPendingAsks.familyId, schema.channelMessages.familyId),
          ),
        )
        .where(
          and(
            eq(schema.channelMessages.familyId, input.familyId),
            eq(schema.channelMessages.parentUserId, input.parentUserId),
            eq(schema.channelMessages.direction, 'out'),
            inArray(schema.channelMessages.status, [...SENT_STATUSES]),
            lte(schema.channelMessages.createdAt, input.asOf),
          ),
        )
        .orderBy(desc(schema.channelMessages.createdAt))
        .limit(1);
    } catch (err) {
      // A lit lane on a database the table has not reached keeps and finds no question;
      // it does not cost the parent this turn.
      if (isUndefinedTable(err)) return { status: 'not_migrated' };
      throw err;
    }
    const [row] = last;
    if (!row || row.question === null) return { status: 'none' };
    if (row.channel !== input.channel || row.providerChatId !== input.providerChatId) {
      return { status: 'other_thread' };
    }
    return { status: 'open', ask: { question: row.question, missing: row.missing ?? '' } };
  };
}

/**
 * What an answer Hale just sent a parent does to the questions it has left open for them,
 * which is the production write behind a pending ask (migration 0167). The router calls
 * it for a turn's ANSWER and for nothing else it sends: the holding line goes out while
 * the turn is still reading, and would close the question the turn is about to read
 * (router/route.ts `openAsks`).
 *
 * EVERY EARLIER QUESTION IS CLOSED, AND CLOSED MEANS DELETED. A question is open only
 * while its reply is Hale's last word to that parent ({@link readPendingAsk}), and this
 * reply is a newer one. So the answer to it, or anything else Hale answers with, takes
 * it out here. A newer word from a sender that is not the router (a reminder, a nudge)
 * closes it for the reader too, and the hourly retention sweep deletes those once the
 * word is older than the turn deadline, so a holding line this turn has not read yet
 * is left for that read. A question a year old is deleted without waiting
 * (rights/message-retention.ts). Then the question THIS reply left
 * open, if it left one, is kept beside its row.
 *
 * A QUESTION LONGER THAN THE TABLE HOLDS IS NOT KEPT (channel-pending-asks.ts names the
 * two bounds, and the table's CHECKs restate them). It is named (rule #11), and the
 * parent's next text is read as a new one.
 *
 * Nothing is read or written while the general answer's search is dark: a dark lane
 * leaves no question open, and a database that does not have the table sends as before.
 */
export async function settlePendingAsks(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    /** The reply's own ledger row. */
    channelMessageId: string;
    ask: PendingAsk | null;
  },
): Promise<void> {
  if (!generalAnswerSearchEnabled()) return;
  await deletePendingAsksOf(database, input);
  if (input.ask === null) return;
  await keepPendingAsk(database, { ...input, ask: input.ask });
}

/**
 * The question one reply left open, kept beside that reply's row, closing nothing else:
 * the second half of {@link settlePendingAsks}, and all of it for an answer sent while
 * another turn is still running (router/side-turn.ts), which reads the questions open as
 * of its own start.
 */
export async function keepPendingAsk(
  database: Database,
  input: { familyId: string; channelMessageId: string; ask: PendingAsk },
): Promise<void> {
  if (!generalAnswerSearchEnabled()) return;
  if (
    input.ask.question.length > schema.PENDING_ASK_QUESTION_MAX_CHARS ||
    input.ask.missing.length > schema.PENDING_ASK_MISSING_MAX_CHARS
  ) {
    console.info({ pendingAsk: 'not_kept', reason: 'too_long' }, NO_PENDING_ASK_KEPT);
    return;
  }
  await database.insert(schema.channelPendingAsks).values({
    channelMessageId: input.channelMessageId,
    familyId: input.familyId,
    question: input.ask.question,
    missing: input.ask.missing,
  });
}

/** Every question Hale has left open for one parent in one family, deleted. How many. */
async function deletePendingAsksOf(
  database: Database,
  input: { familyId: string; parentUserId: string },
): Promise<number> {
  const deleted = await database
    .delete(schema.channelPendingAsks)
    .where(
      and(
        eq(schema.channelPendingAsks.familyId, input.familyId),
        inArray(
          schema.channelPendingAsks.channelMessageId,
          database
            .select({ id: schema.channelMessages.id })
            .from(schema.channelMessages)
            .where(
              and(
                eq(schema.channelMessages.familyId, input.familyId),
                eq(schema.channelMessages.parentUserId, input.parentUserId),
                eq(schema.channelMessages.direction, 'out'),
              ),
            ),
        ),
      ),
    )
    .returning({ id: schema.channelPendingAsks.channelMessageId });
  return deleted.length;
}

/**
 * What a departure did with the questions Hale had left open for the parent who left: how
 * many it deleted, or why it read none. `search_dark` is the lane's own rule (a dark lane
 * keeps no question, and nothing reads the table), and `not_migrated` a database the
 * table has not reached (migration 0167).
 */
export type PendingAsksForgotten = number | 'search_dark' | 'not_migrated';

/**
 * A parent has left a household (coparent/depart.ts), and the questions Hale had left
 * open for them in it go with the seat. Each was put to a phone that is no longer in
 * this family; nothing Hale says to them now would close it, so it would stand until the
 * yearly sweep.
 *
 * It runs INSIDE the departure's transaction, where a statement that fails ends the
 * whole transaction, so it is a savepoint of its own: on a database without the table
 * the delete is rolled back to the savepoint and named, and the departure still commits.
 */
export async function forgetPendingAsks(
  tx: Database,
  input: { familyId: string; parentUserId: string },
): Promise<PendingAsksForgotten> {
  if (!generalAnswerSearchEnabled()) return 'search_dark';
  try {
    return await tx.transaction((savepoint) =>
      deletePendingAsksOf(savepoint as unknown as Database, input),
    );
  } catch (err) {
    if (!isUndefinedTable(err)) throw err;
    console.warn({ pendingAsk: 'not_migrated' }, 'co-parent departure: pending-ask table missing');
    return 'not_migrated';
  }
}

/**
 * The demand-signal write: two columns on the inbound row the parent's message already
 * occupies (migration 0080).
 *
 * The family id is in the WHERE clause as well as the id, matching the router's own
 * rule-#1 backstop in loadInboundContext: the only thing asserting whose message this
 * is came off a queue, and a mismatch must stamp nothing rather than attribute one
 * family's question to another's week.
 *
 * Best-effort by construction. This is telemetry sitting between a parent's question
 * and Hale's answer; a dead index or a locked row is not a reason for them to hear
 * nothing back, so the failure is caught, named and counted rather than thrown. The
 * catch is deliberately broad for that reason and that reason only — it is the boundary,
 * not business logic.
 */
export function recordUnmetIntent(database: Database) {
  return async (input: {
    channelMessageId: string;
    familyId: string;
    lane: UnmetIntentLane;
    category: UnmetIntentCategory;
  }): Promise<UnmetSignalOutcome> => {
    try {
      const updated = await database
        .update(schema.channelMessages)
        .set({ unmetLane: input.lane, unmetCategory: input.category })
        .where(
          and(
            eq(schema.channelMessages.id, input.channelMessageId),
            eq(schema.channelMessages.familyId, input.familyId),
          ),
        )
        .returning({ id: schema.channelMessages.id });
      if (updated.length > 0) return 'recorded';
      console.error(
        { channelMessageId: input.channelMessageId, lane: input.lane },
        'off-domain lane: unmet-intent stamp matched no row',
      );
      return 'not_recorded';
    } catch (err) {
      console.error(
        { err: err instanceof Error ? err.message : 'unknown', lane: input.lane },
        'off-domain lane: unmet-intent stamp failed',
      );
      return 'not_recorded';
    }
  };
}

/**
 * The production lane. Every model stage — the screen, the general answer, and the
 * medical composer — shares ONE client resolver: they are calls on the same turn, and a
 * screen that could reach Anthropic while a composer could not is not a state worth being
 * able to represent.
 *
 * It used to take a `pendingApprovals` reader as well, bound to the approvals query so
 * the count in the deflect could never disagree with the list a "YES 1" would hit. The
 * count is gone with the append that printed it (skill audit P0 #4: nothing Hale texts
 * points at the app), and the reader went with it rather than staying wired to nothing.
 */
export function productionOffDomainLane(
  database: Database,
  client: () => AgentClient,
): OffDomainLane {
  return crisisMarkingLane(database, {
    screen: createInboundLaneScreen(client),
    answer: createGeneralAnswer(client),
    today: async (familyId) => localDate(new Date(), await readFamilyTimezone(database, familyId)),
    place: (familyId) => readFamilyPlace(database, familyId),
    healthPlace: (familyId) => readHealthPlace(database, familyId),
    pendingAsk: readPendingAsk(database),
    medical: createMedicalComposer(client),
    moment: createMomentReply(client),
    recordUnmetIntent: recordUnmetIntent(database),
    language: (familyId) => familySpeechLanguage(database, familyId),
  });
}

/** The moments that answer a crisis. */
const CRISIS_MOMENTS: ReadonlySet<Moment> = new Set(['mental_crisis', 'emergency']);

/** The moments that answer someone hurt, ill, in danger or in crisis: every moment but
 * the one written when the ordinary answer could not be, so a moment added later is a
 * safety reply until it is said not to be. */
const SAFETY_MOMENTS: ReadonlySet<Moment> = new Set(
  MOMENTS.filter((moment) => moment !== 'could_not_answer'),
);

/**
 * The lane, with every crisis reply it writes marked as leaving before it is returned to
 * be sent, and the verdict saying so (VIL-602). A text whose opt-out read failed is held
 * and read again later. The leaving mark keeps that held copy back while the turn sends;
 * the router turns it to answered only once the transport accepted the reply, so a held
 * crisis whose live reply never left is still answered late. A mark that did not land is
 * logged by name and never holds the reply back.
 *
 * Every safety moment it writes, a crisis or not, is marked on the verdict too, from the
 * moment the lane chose and never from the reply's words: whichever reading opened the
 * door (the screen's, the compose's, or the reply to a question Hale left open), the
 * moment writer is the one place a safety reply is written.
 */
export function crisisMarkingLane(database: Database, ports: OffDomainPorts): OffDomainLane {
  return {
    preread(text) {
      return ports.screen.read(text);
    },
    async consider(input) {
      let crisisWritten = false;
      let safetyWritten = false;
      const moment: MomentWriter = {
        async write(text, which, place) {
          const written = await ports.moment.write(text, which, place);
          if (written.status === 'written' && SAFETY_MOMENTS.has(which)) safetyWritten = true;
          if (written.status === 'written' && CRISIS_MOMENTS.has(which)) {
            crisisWritten = true;
            const mark = await markLedgerInbound(database, input.channelMessageId, input.now);
            if (mark !== 'marked') {
              console.info({ mark, moment: which }, 'off-domain lane: crisis reply mark');
            }
          }
          return written;
        },
      };
      const verdict = await offDomainLane({ ...ports, moment }).consider(input);
      if (verdict.status !== 'deflected') return verdict;
      return {
        ...verdict,
        ...(crisisWritten ? { crisisReply: true } : {}),
        ...(safetyWritten ? { safetyReply: true } : {}),
      };
    },
  };
}

/** The mark is keyed by the provider's inbound id, read off the text's ledger row. */
async function markLedgerInbound(
  database: Database,
  channelMessageId: string,
  now: Date,
): Promise<CrisisReplyMark> {
  try {
    const [row] = await database
      .select({ providerMessageId: schema.channelMessages.providerMessageId })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.id, channelMessageId))
      .limit(1);
    return noteCrisisReplyLeaving(database, row?.providerMessageId ?? '', now);
  } catch (err) {
    console.error(
      { mark: 'not_marked', err: err instanceof Error ? err.name : 'unknown' },
      'off-domain lane: crisis reply mark',
    );
    return 'not_marked';
  }
}
