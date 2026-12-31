import type { ActivityPromise } from '~/lib/channel/activity/commitment';
import type { CapabilityNotes } from '~/lib/channel/capabilities/ledger';
import type { ExperienceCardIntent } from '~/lib/channel/coach/experience-card-tool';
import type { FindTurnReading } from '~/lib/channel/coach/find-private';
import type { ReactionChoice } from '~/lib/channel/coach/reaction-tool';
import type { InboundMediaPart } from '~/lib/channel/inbound-media';
import type { PhotoDateOffer, PhotoKeep } from '~/lib/channel/inbound-photo-dates';
import type { TurnPhotoFacts } from '~/lib/channel/inbound-photo-facts';
import type { PlanOffer } from '~/lib/channel/plan/offer';
import type { SpotWatchIntent } from '~/lib/channel/spots/store';
import type { RecordedSignupOffer } from '~/lib/signup/offer-tool';

/**
 * VIL-220 · C1 → VIL-221 · C2 — the seam between the router and the agent.
 *
 * C1 owns everything up to the model and everything after it: threading, ordering, the
 * deterministic answers, flood control, the ledger, the audit row, and the reply. What
 * it does NOT own is the reasoning, so the reasoning lives behind this one method.
 *
 * The interface is deliberately narrow. It takes an already-THREADED turn — the
 * conversation exists and the parent's message is already the last row in it — so C2's
 * job is to read that thread and answer, not to re-resolve who is talking. That is what
 * makes the two tickets separable: C2 can grow tools, streaming, and a terser voice
 * without touching a line of routing, and C1's ordering guarantees hold whatever C2
 * does, because C2 is only ever reached once they have all passed.
 *
 * A throw is a FAILED TURN, not a silent one: the router answers it with the honesty
 * template. So C2 should throw rather than return an apologetic string — an error the
 * router can see is better than one it cannot.
 *
 * WHAT A FAILED TURN OWES THE ROUTER (VIL-260). "Nothing was changed" was the template
 * for every failure, and it was false whenever the turn had already drafted: the
 * propose_* tools commit rows the moment they are called, so a turn that drafts two
 * changes and THEN runs out of steps leaves two real actions in the approvals queue.
 * Telling the parent nothing happened orphans them — they never learn the drafts exist,
 * so the next unrelated "yes" is what finds them. A failure therefore carries what it
 * already did, in {@link ChannelTurnFailed}.
 */

export interface ChannelTurn {
  familyId: string;
  parentUserId: string;
  /**
   * Lit COACH_KNOWN_FIND_SIGNUP_ENABLED on a 1:1 turn. The coach tools resolve a
   * find ref or provider item id against pages Hale already holds.
   */
  knownFindSignup?: true;
  /** Pages Hale already found or offered. Absent when the flag is off or none are held. */
  knownFinds?: readonly {
    title: string;
    url: string;
    ref: string;
    providerItemId: string | null;
  }[];
  /** The thread this turn belongs to; the parent's message is already appended. */
  conversationId: string;
  body: string;
  /**
   * The find-turn read, already started beside the screen. The coach awaits
   * this promise. Absent when the runtime is called on its own, and the coach
   * starts the read once the transcript is in.
   */
  findTurnReading?: Promise<FindTurnReading>;
  now: Date;
  /**
   * What Hale is still waiting to hear back about, as the short noun phrases HALE ITSELF
   * would say them in ("booking that visit", "meeting the family nearby") — never a
   * payload, never another household, never an internal label a parent has not seen.
   *
   * IT IS CONTEXT, NOT INSTRUCTION, and that is why it is here rather than in the skill.
   * The coach is reached on two turns that need it and used to be blind on both:
   *
   *   · a parent plainly ANSWERED something and the resolver could not place which
   *     (2026-08-20). Hale used to reply with a machine-built multiple choice; the coach
   *     can ask the same question as a person, and can only do that if it knows what the
   *     candidates were.
   *   · a parent said something ordinary while a question was pending, and the coach,
   *     knowing nothing about it, said "I don't have a draft waiting for your YES right
   *     now" while one was (the prod failure the resolver eval's first fixture records).
   *
   * Empty is the ordinary case and means exactly what it says: Hale is waiting on nothing.
   */
  standingQuestions: readonly string[];
  /**
   * Who will read the reply. `group` is the family group chat (group onboarding v2):
   * everyone in it sees the answer, so the skill's group rules apply. `direct` is every
   * other turn. Context like `standingQuestions`, and decided in code (wiring.ts), never
   * guessed by the model.
   */
  audience: 'direct' | 'group';
  /**
   * A sign-up ask stopped on this turn without moving. Absent on every other
   * turn, so the ordinary prompt bytes stay what they were.
   */
  signupAskUnmoved?: true;
  /**
   * Linq parts on this turn. The runtime fetches an image into a content block
   * and names a video or a file in the context so the model writes the reply.
   * Absent on a text-only turn.
   */
  inboundMedia?: readonly InboundMediaPart[];
  /**
   * The inbound row this turn answers. The cutover page's ref. Present on a routed
   * turn; absent when the runtime is called on its own.
   */
  inboundChannelMessageId?: string | null;
  /** VIL-477 — the Linq group this turn is in; absent/null on a 1:1 or SMS turn. */
  groupChatId?: string | null;
  /**
   * The router lit this turn's answer to go out as several short bubbles: a 1:1 iMessage
   * chat while COACH_BUBBLES_ENABLED is lit for the family. Decided in code (route.ts),
   * never by the model. When set, a line break in `ChannelTurnResult.reply` is a bubble
   * boundary and appears nowhere else (coach/reply.ts REPLY_BUBBLE_BREAK). Absent on
   * every other turn, whose reply never carries one from the coach.
   */
  replyBubbles?: boolean;
  /**
   * The router lit this group iMessage turn for Kat's voice: one or two short
   * bubbles, and help landing a plan the group is already making. Set only
   * while LINQ_GROUP_KAT_VOICE_ENABLED is on. Absent, a group reply stays one
   * text and the 1:1 bubble skill is never loaded onto it.
   */
  groupKatVoice?: boolean;
  /**
   * VIL-680 — the router lit this turn for a tapback on the parent's message: a 1:1 chat
   * Linq said is iMessage, with the parent's message id, while LINQ_REACTIONS_ENABLED is lit
   * for the family (router/reaction-plan.ts). Decided in code, never by the model. Absent on
   * every other turn.
   */
  reactions?: boolean;
  /**
   * VIL-413 — facts Hale already read from this turn's photo or PDF. Set by the
   * coach runtime, never by the router, and only on a 1:1 turn while
   * INBOUND_PHOTO_FACTS_ENABLED is lit. Absent on a text-only turn, a group turn, and
   * when the extract found nothing.
   */
  photoFacts?: TurnPhotoFacts;
  /**
   * VIL-792 — what may be kept off this turn's photo or PDF, or why nothing may. Set by the
   * coach runtime, and only on a 1:1 turn that carried one while INBOUND_PHOTO_DATES_ENABLED
   * is lit. Present, it is the only thing propose_calendar_add may ask about.
   */
  photoKeep?: PhotoKeep;
  /**
   * How many texts the parent sent back to back that this turn reads as one (burst.ts).
   * Absent unless two or more, so a lone turn keeps its prompt bytes and cache keys.
   */
  burstSize?: number;
  /**
   * The door's opt-out read could not read this turn's text, or one of the texts it reads
   * as one, so it may be a stop (inbound-route.ts). Decided in code (route.ts), never by
   * the model. No sign-up ask moves on such a turn, whether or not a hold row stands for
   * the number. Absent on every other turn.
   */
  optOutUnread?: true;
}

/**
 * What one turn produced: the reply, plus anything the turn PROMISED that the router
 * must write down once the reply has actually been sent.
 *
 * Both promises ride OUT rather than being written by their tools because a ledger row is
 * minted against the outbound message that carried it, and that message does not exist
 * until the router sends it. Null is the ordinary case for each and means exactly one
 * thing: this turn promised that.
 */
export interface ChannelTurnResult {
  reply: string;
  planOffer: PlanOffer | null;
  /**
   * The "I'll come back to you" this turn said out loud, if it said one. The sweep owes
   * this family an answer within the day — see channel/activity/commitment.ts for what a
   * promise with no row behind it cost on 2026-08-20.
   */
  activityPromise: ActivityPromise | null;
  /**
   * The course page this turn started watching, if it started one. Rides out for the
   * reason the two above it do, and with one extra edge: `watched_spots.created_from`
   * is the outbound row that carried the arming sentence, so a turn that composed
   * "I'm watching that" and never reached a transport arms nothing at all.
   */
  spotWatch: SpotWatchIntent | null;
  /**
   * VIL-497 — the one find the model chose to send as a Linq experience card (url from a
   * tool ref, title model-written), or null/absent. Only ever set while
   * `LINQ_EXPERIENCES_ENABLED` is lit on a 1:1 turn; the router delivers it after the text.
   */
  experienceCard?: ExperienceCardIntent | null;
  /**
   * VIL-477 — a member plainly asked Hale to leave this group, and the model's reply is
   * its goodbye. Only ever true while `LINQ_GROUP_LEAVE_ENABLED` is lit on a group turn;
   * the router leaves AFTER the reply is sent, through the guarded `leaveGroupOnFamilyAsk`.
   * `ifLeaveFails` is the model's own line sent only if that leave is then refused.
   */
  groupLeave?: { ifLeaveFails: string } | null;
  /**
   * VIL-303 · what this reply said about a deferred capability: a no it gave, or an
   * earlier no it corrected. Rides out for the reason the promises above do, and the
   * router writes it only once the reply is sent. Null or absent means neither.
   */
  capabilityNotes?: CapabilityNotes | null;
  /**
   * The sign-up offers this turn's `offer_signup` recorded, each with the text the coach was
   * handed to send. The router sends that text as the reply, then stamps the offer by id
   * once it went out, so an offer the parent was never shown never takes their bare yes.
   * Absent means none.
   */
  signupOffers?: readonly RecordedSignupOffer[];
  /**
   * VIL-495 — the model chose to say this reply as a voice memo. Only ever true while
   * `LINQ_VOICE_MEMOS_ENABLED` is lit on a 1:1 turn. The router sends the SAME reply as a
   * memo when every send-time gate holds (linq/voice-reply.ts), and as text otherwise.
   */
  voiceMemo?: boolean;
  /**
   * This reply was written by the fast model after the slow path was stopped.
   * Absent on an ordinary turn, so its result shape is today's.
   */
  cutover?: true;
  /**
   * VIL-680 — the tapback the model chose for the parent's message, with how many other
   * tools this turn ran: a turn whose tools ran keeps its words (router/reaction-plan.ts).
   * Only on a turn lit for reactions (`ChannelTurn.reactions`); null there when the model
   * chose none.
   */
  reaction?: (ReactionChoice & { otherToolCalls: number }) | null;
  /**
   * VIL-581 · the actions this turn's tools drafted, so a turn that breaks AFTER the
   * coach returned (the claim read) can still send the drafts receipt. The production
   * runtime always sets it; absent means none.
   */
  draftedActionIds?: readonly string[];
  /**
   * VIL-616 · the reply was written after `read_email` handed this turn an email's text,
   * so it may repeat a stranger's name, number or code. The router marks the thread row
   * it lands in, and the nightly memory writer never learns from that row. The
   * production runtime always sets it; absent means no email was read.
   */
  emailRead?: boolean;
  /**
   * Finds this turn's search already handed over. Absent when there were none.
   * A reply that then says the listings could not be pulled is rewritten.
   */
  findsHanded?: number;
  /**
   * This turn's find_activities returned picks that fit the child's age, and a
   * model read the draft as only a promise to keep looking, with no class named.
   * Absent unless COACH_FINDS_IN_HAND_ENABLED is on. The router reasks once.
   */
  promiseOnlyWithFinds?: true;
  /**
   * False when this turn asked for a registration opening and was handed no
   * window and no date. A later text is then a registration watch. Absent on
   * every other turn, so a find's "I'll text you" stays an activity follow-up.
   */
  registrationDateHanded?: boolean;
  /**
   * VIL-792 — present on a lit turn that carried a photo or a PDF. `offer` is the page's
   * own occasion the coach asked about, or null when it asked about none. The router writes
   * the offer row after the send, and reads no other offer out of this reply.
   */
  photoDate?: { offer: PhotoDateOffer | null };
}

export interface ChannelCoachRuntime {
  /**
   * `rejectedLastAttempt` is WHY THE LAST ATTEMPT WAS NOT SENDABLE — the reconciliation
   * primitive's violations (VIL-293), in the second person the model will act on.
   *
   * Empty on every first attempt, which is nearly every turn. Non-empty means this turn
   * has already run once and wrote a sentence claiming a row that does not exist: a
   * watch nothing is watching, a follow-up nothing registered, a booking nothing holds.
   * The reply was NOT sent, so it is a rewrite rather than a correction — the parent has
   * heard nothing yet.
   *
   * A PARAMETER RATHER THAN A FIELD ON {@link ChannelTurn}, because a turn is what a
   * parent said and this is what Hale got wrong about it. `HandlerContext` widens
   * `ChannelTurn`, and every deterministic handler in the chain would otherwise carry a
   * field about a model retry none of them can have.
   *
   * REQUIRED, not optional (rule #11): a caller that forgot it would silently get the
   * first-attempt prompt on a retry, and the turn would compose the same false sentence
   * forever with nothing saying why.
   */
  respond(turn: ChannelTurn, rejectedLastAttempt: readonly string[]): Promise<ChannelTurnResult>;
  /**
   * Starts the find-turn read once the deterministic handlers have declined.
   * The coach awaits the promise from {@link ChannelTurn.findTurnReading} and
   * does not read again. Absent on a stub or a test coach.
   */
  prereadFindTurn?(input: {
    text: string;
    conversationId: string;
    signal?: AbortSignal;
    familyId?: string;
    channelMessageId?: string | null;
  }): Promise<FindTurnReading>;
  /**
   * One more model reply after the last retry still could not finish.
   * Gemini first, Bedrock Sonnet 4.6 only if that misses. Never a canned line.
   * Absent on a stub coach: the router logs `not_configured` and sends nothing.
   */
  lastResortReply?(turn: ChannelTurn): Promise<ChannelTurnResult>;
}

/**
 * A turn that broke, carrying the actions it had already drafted before it did.
 *
 * The ids are the turn's own — minted by the propose_* tools during THIS text, never a
 * query of what happens to be pending — so the count in the reply cannot include a draft
 * the parent has already been told about.
 */
export class ChannelTurnFailed extends Error {
  readonly draftedActionIds: readonly string[];
  /**
   * The turn wrote nothing: no tool call, no draft. The router leaves the job
   * deferred so a later run can still answer. A turn that wrote is not this,
   * because a re-drive would repeat the write.
   */
  readonly untouched: boolean;

  constructor(
    message: string,
    options: { cause?: unknown; draftedActionIds: readonly string[]; untouched?: boolean },
  ) {
    super(message, { cause: options.cause });
    this.name = 'ChannelTurnFailed';
    this.draftedActionIds = options.draftedActionIds;
    this.untouched = options.untouched ?? false;
  }
}

/** What a failed turn committed, or nothing at all — the ordinary case, and the one
 * where "nothing was changed" is the true sentence. */
export function draftsFromFailure(err: unknown): readonly string[] {
  return err instanceof ChannelTurnFailed ? err.draftedActionIds : [];
}

/**
 * The fast reply did not produce an answer. The slow path is already stopped, so the
 * router defers the turn on the short deadline retry rather than leaving the parent
 * unanswered or sending a placeholder.
 */
export class CutoverUnanswered extends ChannelTurnFailed {
  readonly cutoverMiss = true;

  constructor(
    message: string,
    options: { cause?: unknown; draftedActionIds: readonly string[]; untouched?: boolean },
  ) {
    super(message, options);
    this.name = 'CutoverUnanswered';
  }
}

/**
 * The stub C1 shipped with, and the reason the inbound leg went live before C2 did.
 *
 * Production now wires the real runtime (`~/lib/channel/coach/runtime`, VIL-221), but
 * this stays: it is the degraded implementation, answering every message with the
 * Conversation Design's out-of-scope line (§3) — an honest statement of what Hale does
 * plus where the rest lives. C2 keeps that same line for genuinely out-of-scope asks,
 * so the stub is the narrow case of the real thing rather than a dead alternative.
 */
/** VIL-504 · Degraded coach: send nothing rather than a fixed out-of-scope line. */
export function capabilityStubRuntime(): ChannelCoachRuntime {
  return {
    async respond() {
      return { reply: '', planOffer: null, activityPromise: null, spotWatch: null };
    },
  };
}
