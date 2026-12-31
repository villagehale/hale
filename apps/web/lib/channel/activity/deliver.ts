import { type Database, schema } from '@hale/db';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { deliverFamilyOutbound, notePermanentSkip } from '~/lib/channel/linq/family-outbound';
import { withOptOut } from '~/lib/channel/opt-out';
import type { OptOutForm } from '~/lib/channel/opt-out';
import {
  type CadenceLane,
  handOffProactive,
  isQueuedForDecider,
} from '~/lib/channel/proactive/queue';
import type { refuseUnbackedSend } from '~/lib/channel/reconcile/gate';
import type { threadProactiveMessage } from '~/lib/channel/thread';
import type { fulfillCommitment } from '~/lib/commitments/ledger';
import {
  ACTIVITY_WATCH_DUE_HOURS,
  type ActivityPromise,
  type ActivityPromiseRecordOutcome,
} from './commitment';
import type { PageVerdict } from './evidence';
import {
  type FollowUpComposer,
  type FollowUpFallback,
  type FollowUpPick,
  asksTheParent,
} from './followup-note';
import type { EmptySearch } from './lane';
import { factKeys, statesAFigure, statesNoCost } from './quote-match';
import { SLOTS_IN_TEXT } from './share-page';
import { ACTIVITY_HELD_TOPIC, heldOptionsNote, venuePage, withVenuePages } from './venue-pages';

/**
 * THE ONE PATH A KEPT PROMISE TAKES TO A PHONE.
 *
 * Two things now decide to answer an activity promise: the hourly sweep (sweep.ts), which
 * keeps every promise that has come due, and the question-time deep job (deep-job.ts),
 * which keeps each promise minutes after it is made, by opening the pages the answer is
 * on. They disagree about a great deal — which
 * research runs, what a failure costs, whether to fall back to a snippet search — and
 * they must not disagree about ONE thing: what happens between a set of picks and a
 * parent reading them.
 *
 * That stretch is this module, and it is a single copy on purpose. It holds the two send
 * gates, the venue pages, the CASL line, the ledger row, the thread append, the fulfilment
 * and the continuation promise — steps in a fixed order where several of them were added
 * because one had gone wrong in production. A second implementation of it would pass its
 * own tests and drift: this codebase already ran two parallel classify→review pipelines
 * and learned what that costs.
 *
 * THE ORDER IS THE DESIGN, and two places in it are load-bearing:
 *
 *   THE GATES RUN LAST, on the string that actually leaves. Venue pages are appended
 *   AFTER the composer's own gates have passed, and on 2026-08-22 a question appended
 *   past a green gate reached a parent. Everything between a gate and `transport.send`
 *   is unchecked by construction, so the question check runs again on the wire body.
 *
 *   THE WATCH IS WRITTEN AFTER THE FULFILMENT. The ledger permits one open promise of a
 *   kind per family, so recording the continuation first would be refused by the partial
 *   unique index and the watch would silently not exist.
 */

/** WHAT THIS FOLLOW-UP ACTUALLY DID TO GET ITS ANSWER — the row an ops reader needs and
 * did not have.
 *
 * Diagnosing the 2026-08-22 message took an hour of live probing because its audit row
 * said `{"picks":2}` and nothing else. Every question that mattered — did the deep pass
 * run, did it open a page, was the page refused, did the search return anything — had no
 * answer anywhere. COUNTS ONLY: never a venue, never a URL, never a subject (rule #1). */
export interface FollowUpEvidence {
  picks: number;
  deepRead: number;
  deepUnread: number;
  pagesRead: number;
  pagesRefused: number;
  searchResults: number;
}

export function noEvidence(): FollowUpEvidence {
  return { picks: 0, deepRead: 0, deepUnread: 0, pagesRead: 0, pagesRefused: 0, searchResults: 0 };
}

/**
 * IS THERE ANYTHING LEFT TO COME BACK FOR?
 *
 * Nothing found at all, or a best find whose day or price the answer could not carry.
 * Those are the two shapes where a parent is left holding half a thing — and they are
 * exactly the two shapes that used to end in "Want me to check back once they're up?",
 * which is Hale asking permission for the work it is going to do anyway.
 *
 * Read off the TOP pick because the top pick is what the text leads with (followup-note.ts
 * `topPickLeads`); a complete second find does not fill the gap in the one the parent
 * actually sees.
 */
export function watchWarranted(picks: readonly FollowUpPick[]): boolean {
  const top = picks[0];
  if (!top) return true;
  return !carriesFact(top.when, 'when') || !carriesFact(top.price, 'price');
}

/**
 * A FIELD THAT EXPLAINS ITS OWN ABSENCE IS AN ABSENCE — AND SO IS ONE WITH NO FACT IN IT.
 *
 * The extract skill says to leave `when` and `price` out when no page carried them, and
 * live on 2026-08-22 the Cartwheels turn did not: it filled `price` with "Not listed on
 * main site; pricing varies by term length and is only visible after logging into the
 * Registration Website" and `when` with a paragraph about a PDF it could not decode.
 * Read as prose those are values; read as facts they are gaps — and a null check alone
 * let the one venue this whole arc is named after come back with nothing to watch for.
 *
 * NO WORD LIST DECIDES IT. "Fees set by Council each year,
 * published in the current Recreation Guide" claims nothing and answers nothing: it is a
 * sentence about where a price lives, offered where a price should be. It survived only
 * by accident until 2026-08-24 — the old absence regex matched the "nt" in "current" —
 * and when that bug was fixed Hale started handing it over as a complete find and writing
 * no follow-up, leaving the parent with no price and no promise to get one.
 *
 * So a schedule fact must also CARRY one: a day, a clock time, a date or an amount
 * (quote-match.ts's anchors, the same reading the refutation uses). Erring towards "this
 * is a gap" costs a watch Hale would have kept anyway; erring the other way is a parent
 * told they have the whole answer.
 *
 * EXCEPT THAT FREE IS A PRICE. Measured across the corpus's twenty-six distinct top picks,
 * demanding a figure moved six of them and five were free drop-ins — a complete answer
 * turned into an open question, on one of this product's beachhead subjects. Which field
 * is being read decides whether "free" means anything, so the field says which it is.
 */
function carriesFact(field: string | null, kind: 'when' | 'price' | 'registration'): boolean {
  if (field === null || field.trim() === '') return false;
  if (kind === 'price' && statesNoCost(field)) return true;
  return statesAFigure(field);
}

/**
 * THE SLOTS THE TEXT CARRIES, and the ones held for when the parent asks.
 *
 * The best {@link SLOTS_IN_TEXT} lead. A registration date is the fact that decides
 * whether a parent acts today, so when none of them states one and a held slot does, the
 * first such slot rides in the text as well. The extract is asked to put that row second;
 * on 2026-11-09 a live extract put it third, and the date it had opened a page to read
 * never reached the parent.
 */
export function textSlots<T extends FollowUpPick>(slots: readonly T[]): { picks: T[]; held: T[] } {
  const picks = slots.slice(0, SLOTS_IN_TEXT);
  const held = slots.slice(SLOTS_IN_TEXT);
  const dated = (slot: T) => carriesFact(slot.registration ?? null, 'registration');
  const at = picks.some(dated) ? -1 : held.findIndex(dated);
  if (at === -1) return { picks, held };
  return { picks: [...picks, held[at]!], held: held.filter((_, index) => index !== at) };
}

/**
 * WHAT A FOLLOW-UP TELLS THE PARENT, as facts rather than as prose.
 *
 * Every day, clock time, date, amount and number in the `when`, `price` and `registration`
 * of the picks the text carries — keyed by the field it came from, because a date the
 * parent was given as a start date and the same date given as the day registration opens
 * are two different things to know. Free counts as a price fact for the reason
 * {@link carriesFact} gives. Held options are left out: they never reached the text.
 *
 * NO VENUE NAME. The same venue comes back from two research runs as "Westside Pool" and
 * "Westside Community Pool", and a key that read those as two facts would turn every
 * rephrasing into news — the repeat this exists to stop (VIL-564).
 */
export function followUpFacts(picks: readonly FollowUpPick[]): string[] {
  const facts = new Set<string>();
  for (const pick of picks) {
    const fields = { when: pick.when, price: pick.price, registration: pick.registration ?? null };
    for (const [name, value] of Object.entries(fields)) {
      if (value === null || value.trim() === '') continue;
      for (const key of factKeys(value)) facts.add(`${name}:${key}`);
      if (name === 'price' && statesNoCost(value)) facts.add('price:free');
    }
  }
  return [...facts].sort();
}

/**
 * DID THIS RESEARCH TURN UP SOMETHING THE PARENT HAS NOT HEARD?
 *
 * A watch exists because the last follow-up still owed the parent a day or a price. The
 * next look is worth a text only if it found one: a time, a price, a date, an opening.
 * Without this the sweep re-sent "I couldn't pin down the days, I'll keep watching" a
 * week apart under a fresh promise each time (2026-10-20 and 2026-10-28).
 */
export function learnedSomethingNew(
  picks: readonly FollowUpPick[],
  heard: readonly string[],
): boolean {
  const known = new Set(heard);
  return followUpFacts(picks).some((fact) => !known.has(fact));
}

/** Who the promise is owed to, and the thread it was made in. */
export interface FollowUpRecipient {
  parentUserId: string;
  /** The conversation the promise was made in, so the answer lands where the question was
   * asked. Null when the carrying message was not threaded. */
  conversationId: string | null;
  /** The parent's one proactive language (`parentLanguage`). The follow-up is written in it. */
  language: string;
  /** The 1:1 iMessage chat the promise was made in, and the parent's ask in it (the inbound
   * the promise answered), so the answer threads under the ask as every reply does. Null on
   * SMS, in a group, or wherever the ask is not known to be 1:1. The transport replies in
   * that chat only while it is still this parent's 1:1 on this line. */
  thread: { chatId: string; messageId: string } | null;
}

/** The effects a delivery performs. Every one is REQUIRED (rule #11): a sender that could
 * be wired without a transport, without a ledger writer or without the reconciliation gate
 * is a sender that can close a promise having sent nothing, and look identical doing it. */
export interface FollowUpDelivery {
  composer: FollowUpComposer;
  refuseUnbackedSend: typeof refuseUnbackedSend;
  resolveSendablePhone(database: Database, parentUserId: string): Promise<string | null>;
  transport: ChannelTransport;
  recordSend(
    database: Database,
    write: {
      familyId: string;
      parentUserId: string;
      templateKey: string;
      dedupeKey: string;
      providerMessageId: string;
      relatedConversationId: string | null;
      sentAt: Date;
      channel?: 'sms' | 'imessage';
      providerChatId?: string | null;
    },
  ): Promise<string>;
  audit(database: Database, row: Record<string, unknown>): Promise<void>;
  threadMessage: typeof threadProactiveMessage;
  fulfillCommitment: typeof fulfillCommitment;
  recordWatch(
    database: Database,
    input: {
      familyId: string;
      promise: ActivityPromise;
      channelMessageId: string | null;
      dueInHours: number;
      /** Everything the parent has now been told on this subject: what they had heard
       * before this message, and what this message said. */
      heardFacts: readonly string[];
      askLanguage: string | null;
      now: Date;
    },
  ): Promise<ActivityPromiseRecordOutcome>;
}

export interface FollowUpDeliveryInput {
  commitmentId: string;
  familyId: string;
  subjectChildId: string | null;
  /** The de-identified subject the promise was about — what the message is grounded on. */
  subject: string;
  recipient: FollowUpRecipient;
  /** The dedupe key the send is claimed under. The two callers derive it the SAME way
   * (`activity_followup:<commitment id>`) so a question-time send and an hourly tick can
   * never both reach a parent about one promise. */
  dedupeKey: string;
  /** The CASL form this send carries, decided by the outbound gate. */
  optOut: OptOutForm;
  /** What goes in the TEXT — the best one or two. */
  picks: readonly FollowUpPick[];
  /** Options that did not fit in the text. Empty when everything found is already in
   * `picks`. The parent can ask for these in the chat. */
  held: readonly FollowUpPick[];
  /** What the pages actually read license this message to say about what a page does NOT
   * carry (evidence.ts `PageVerdict`). Never inferred from how many facts survived the
   * refutation - see `FollowUpGrounding.pageEvidence`. */
  pageEvidence: PageVerdict;
  evidence: FollowUpEvidence;
  /** An empty shallow search's area and research (lane.ts `EmptySearch`), if any. */
  searched?: EmptySearch;
  /** What the parent had already been told on this subject before this message — the
   * watch row's `heardFacts`, or null when no follow-up has answered this promise yet. */
  heardFacts: readonly string[] | null;
  /** The promise row's `askLanguage`: the language tag of the parent's ask. Carried onto
   * the watch this delivery mints, which keeps answering the same ask. */
  askLanguage: string | null;
  /** Structured find fields carried onto a watch so the next look uses the same filter. */
  findConstraints?: {
    window?: string | null;
    day?: string | null;
    time?: string | null;
    level?: string | null;
  } | null;
  /** `immediate` for the question-time job while `deep-followup-now` is lit: the second
   * half of a reply in a live conversation, which never waits for the hourly decider.
   * `candidate` for the sweep, and for the question-time job while it is dark. */
  lane: CadenceLane;
}

/** What became of one delivery. Named rather than void, and never folded: `deferred` is
 * the model failing to write a sendable sentence, `refused_at_send` is CODE having put an
 * unbacked claim or a question into a body the gates had already passed, and a run with a
 * non-zero second number has a bug in the append path (rule #11). */
export type FollowUpDeliveryOutcome =
  | {
      status: 'sent';
      channelMessageId: string;
      /** The search ran and there was nothing. Still sent, still kept. */
      emptyHanded: boolean;
      /** The message says Hale is still watching. */
      watch: boolean;
      /** The continuation row behind that sentence: true written, false NOT written (the
       * worst outcome this path has), null when no watch was claimed. */
      watchRecorded: boolean | null;
    }
  | { status: 'deferred'; reason: FollowUpFallback }
  | { status: 'refused_at_send'; reasons: readonly string[] }
  | { status: 'skipped'; reason: string }
  | { status: 'queued' };

const DAY_MS = 24 * 60 * 60 * 1000;
const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * When a queued find stops being worth sending, from the picks' own dates. A find whose
 * every pick names its day is worth sending until a day after the last of them (a day of
 * slack, so no zone in the Americas sees it expire before its own evening). A find with an
 * undated pick (a season class, a program) was read live off its page today, and Hale
 * says live facts only (registration facts are never cached): it is worth sending until
 * a day after that read, after which the next sweep reads the page again.
 */
export function findWorthlessAfter(picks: readonly FollowUpPick[], readAt: Date): Date {
  const days = picks.map((pick) => CALENDAR_DAY.exec(pick.eventDate?.trim() ?? ''));
  if (picks.length > 0 && days.every((day) => day !== null)) {
    const last = Math.max(
      ...days.map((day) => Date.UTC(Number(day?.[1]), Number(day?.[2]) - 1, Number(day?.[3]))),
    );
    return new Date(last + 2 * DAY_MS);
  }
  return new Date(readAt.getTime() + DAY_MS);
}

/**
 * Compose the message, gate it, send it, and close the promise against the row that
 * carried it.
 *
 * A `deferred` or `refused_at_send` outcome leaves the promise OPEN, deliberately and in
 * both cases: the next tick composes a whole message, and a canned sentence in its place
 * would be Hale saying something nobody wrote for this family.
 */
export async function deliverFollowUp(
  database: Database,
  deps: FollowUpDelivery,
  input: FollowUpDeliveryInput,
  now: Date,
): Promise<FollowUpDeliveryOutcome> {
  // THE OFFER IS A PROPOSAL, AND A PROPOSAL IS A ROW — decided HERE, before a word is
  // composed, because the composer's gates read it. `watch` is what the message is
  // allowed to say and what the ledger is about to be told, and they are one value so
  // they cannot disagree (#521, and the 2026-08-22 repeat of it through this door).
  if (await isQueuedForDecider(database, input.familyId, input.dedupeKey)) {
    return { status: 'queued' };
  }
  const watch = watchWarranted(input.picks);
  const composed = await deps.composer.compose({
    subject: input.subject,
    language: input.recipient.language,
    picks: input.picks,
    pageEvidence: input.pageEvidence,
    watch,
    moreRemaining: input.held.length,
    ...(input.searched ? { searched: input.searched } : {}),
  });
  if (composed.status === 'deferred') {
    console.error(
      { commitmentId: input.commitmentId, reason: composed.reason },
      'activity follow-up: nothing sendable composed - promise left open for the next tick',
    );
    return { status: 'deferred', reason: composed.reason };
  }

  const to = await deps.resolveSendablePhone(database, input.recipient.parentUserId);
  if (!to) {
    // The gate just said this parent has a live channel, so there IS one — a missing
    // number here is a contradiction, not a state to paper over.
    throw new Error(
      `activity follow-up: no send target for parent ${input.recipient.parentUserId}`,
    );
  }

  // THE VENUE'S OWN PAGE, appended by code after the composer's gates. The model is
  // refused any URL, and that gate stays: a model that may write links will write a
  // wrong one. Each page here is the address the pick was read off.
  const message = withVenuePages(
    composed.message,
    input.picks.map((pick) => venuePage(pick)).filter((url): url is string => url !== null),
  );

  const body = withOptOut(message, input.optOut);
  // THE GATE, RE-READ ON THE STRING THAT ACTUALLY LEAVES — and it must stay the last
  // thing before the send, because everything between it and `transport.send` is
  // unchecked by construction. `followUpViolations` refuses a question in the sentence
  // the MODEL wrote, and then two appends run after it; a mutation that added "Want me
  // to check back once they're up?" here survived all 193 tests of this lane. A question
  // on the wire has no row behind it, so the parent's yes lands on whatever the router
  // guesses next (2026-08-22). Refused rather than trimmed: the promise stays open and
  // the next tick composes a whole message.
  if (asksTheParent(body)) {
    console.error(
      { commitmentId: input.commitmentId },
      'activity follow-up: the wire body asks the parent a question - refused at the send boundary, promise left open',
    );
    return { status: 'refused_at_send', reasons: ['asks_the_parent'] };
  }
  // THE SECOND HALF OF THE SAME BOUNDARY (VIL-293). The gate above asks whether the wire
  // body asks anything; this asks whether it CLAIMS anything — a booking with nothing on
  // the calendar, a registration watch nothing is watching, a promise about Hale's own
  // behaviour. The composer's own grounding gates cover the claim this lane is most
  // likely to invent ("I'll keep looking" with `watch: false`, followup-note.ts); these
  // are the three it has no opinion about.
  const unbacked = await deps.refuseUnbackedSend(database, {
    familyId: input.familyId,
    body,
    now,
    lane: 'activity_followup',
    parentUserId: input.recipient.parentUserId,
  });
  if (unbacked.length > 0) {
    console.error(
      { commitmentId: input.commitmentId, reasons: unbacked },
      'activity follow-up: the wire body claims a row that does not exist - refused at the send boundary, promise left open',
    );
    return { status: 'refused_at_send', reasons: unbacked };
  }

  if (await isQueuedForDecider(database, input.familyId, input.dedupeKey)) {
    return { status: 'queued' };
  }
  const handedOff = await handOffProactive(
    database,
    [
      {
        familyId: input.familyId,
        parentUserId: input.recipient.parentUserId,
        kind: 'activity_followup',
        category: 'activity_followup',
        templateKey: 'activity_followup:kept',
        what: message,
        why: 'activity_followup',
        sourceUrl: null,
        worthlessAfter: findWorthlessAfter(input.picks, now),
        parentRequested: false,
        dedupeKey: input.dedupeKey,
        payload: { auditVerb: 'activity_followup_sent', fulfillKind: 'activity_followup' },
      },
    ],
    input.lane,
  );
  if (handedOff === 'queued') {
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_queued',
      targetTable: 'agent_commitments',
      targetId: input.commitmentId,
      after: { kind: 'activity_followup' },
    });
    return { status: 'queued' };
  }

  const delivered = await deliverFamilyOutbound(database, {
    familyId: input.familyId,
    body,
    to,
    legacy: deps.transport,
    bubbleKind: 'discretionary',
    ...(input.recipient.thread ? { replyIn: input.recipient.thread } : {}),
    now,
  });
  if (delivered.status === 'held') {
    console.warn(
      { familyId: input.familyId, reason: delivered.reason },
      'activity follow-up: held',
    );
    return { status: 'deferred', reason: delivered.reason };
  }
  if (delivered.status === 'skipped') {
    console.warn(
      { familyId: input.familyId, code: delivered.reason },
      'activity follow-up: outbound skipped',
    );
    if (delivered.reason !== 'not_configured') {
      await notePermanentSkip(database, {
        familyId: input.familyId,
        parentUserId: input.recipient.parentUserId,
        category: 'activity_followup',
        templateKey: 'activity_followup:kept',
        dedupeKey: input.dedupeKey,
        reason: delivered.reason,
        now,
      });
    }
    return { status: 'skipped', reason: delivered.reason };
  }
  const channelMessageId = await deps.recordSend(database, {
    familyId: input.familyId,
    parentUserId: input.recipient.parentUserId,
    templateKey: 'activity_followup:kept',
    dedupeKey: input.dedupeKey,
    providerMessageId: delivered.providerMessageId,
    relatedConversationId: input.recipient.conversationId,
    sentAt: now,
    channel: delivered.channel === 'imessage' ? 'imessage' : 'sms',
    providerChatId: delivered.chatId,
  });
  await deps.audit(database, {
    familyId: input.familyId,
    actor: 'system',
    actionTaken: 'activity_followup_sent',
    targetTable: 'channel_messages',
    targetId: channelMessageId,
    // COUNTS, never the finds themselves: an audit row is read by ops and by a
    // right-to-access export, and neither needs the venue names (rule #1). What it DOES
    // need is what this follow-up did to get its answer — see FollowUpEvidence.
    after: { ...input.evidence, watch },
  });
  // Threaded so the parent's answer arrives as an ordinary coach turn with the finds in
  // front of it. The COMPOSED sentence, not the wire body: the CASL line belongs on the
  // wire and nowhere else (plan check-in keeps the same rule, for the same reason).
  await deps.threadMessage(database, {
    familyId: input.familyId,
    parentUserId: input.recipient.parentUserId,
    body: message,
  });
  // Options that did not fit, as JSON the coach re-reads when the parent asks. Not a
  // sentence, and not part of the text that just went out.
  const heldNote = heldOptionsNote(input.held);
  if (heldNote) {
    await deps.threadMessage(database, {
      familyId: input.familyId,
      parentUserId: input.recipient.parentUserId,
      body: heldNote,
      topic: ACTIVITY_HELD_TOPIC,
    });
  }
  // KEPT, against the message that kept it — including when the message was bad news. The
  // promise was to come back.
  await deps.fulfillCommitment(database, {
    familyId: input.familyId,
    kind: 'activity_followup',
    channelMessageId,
    now,
  });

  const sent = {
    status: 'sent' as const,
    channelMessageId,
    emptyHanded: input.picks.length === 0,
    watch,
  };
  if (!watch) return { ...sent, watchRecorded: null };

  // THE CONTINUATION, minted against the message that carried the sentence — the same
  // send-time discipline the coach's own promise keeps, and AFTER the fulfilment above
  // because the ledger permits one open promise of a kind per family.
  //
  // It never throws. The parent already has the text, so an exception here would buy a
  // carrier retry and a duplicate send — the failure is a COUNT instead, because a
  // message that says Hale is still watching with no row behind it is the exact defect
  // this whole change is about.
  const recorded = await deps.recordWatch(database, {
    familyId: input.familyId,
    promise: {
      subject: input.subject,
      childId: input.subjectChildId,
      ...(input.findConstraints ?? {}),
    },
    channelMessageId,
    dueInHours: ACTIVITY_WATCH_DUE_HOURS,
    heardFacts: [...new Set([...(input.heardFacts ?? []), ...followUpFacts(input.picks)])].sort(),
    askLanguage: input.askLanguage,
    now,
  });
  if (recorded.status === 'recorded') {
    // A SILENT WATCH: Hale will text again on this, and the text that just went out never
    // told the parent so. Not refused (whether to mention it is the model's call), but
    // counted, because an unannounced later text strains "the parent opens the thread".
    if (!composed.mentionsWatch) {
      console.warn(
        { code: 'silent_watch', picks: input.picks.length },
        'activity follow-up: silent watch - row written, sent text never mentions it',
      );
    }
    return { ...sent, watchRecorded: true };
  }
  console.error(
    { commitmentId: input.commitmentId, reason: recorded.reason },
    'activity follow-up: the parent was told Hale is still watching and no row was written',
  );
  return { ...sent, watchRecorded: false };
}
