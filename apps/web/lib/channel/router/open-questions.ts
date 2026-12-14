import type { Database } from '@hale/db';
// Type-only, so the cycle with approval.ts (which imports `approvalSubjects` from here)
// is erased at build time. One shape for a drafted action, owned by the spine that reads
// them, rather than a structural copy the two files could drift apart on.
import { matchApprovedCalendarAdd, unapprovedCalendarAddIds } from '~/lib/channel/calendar-ask';
import { CALL_TIMEOUT_MS, READER_TIMEOUT } from '~/lib/channel/config';
import { actionTypeLabel } from '~/lib/format/labels';
import type { PendingAction } from './approval';
import { isCallTimeout, withTimeout } from './deadline';
import { MAX_LISTED_APPROVALS } from './fast-path';

/**
 * WHAT HALE IS CURRENTLY WAITING TO HEAR BACK ABOUT — every open question, derived.
 *
 * THERE IS NO REGISTRY TABLE AND THERE MUST NOT BE ONE. Every question below is already
 * implied by state some module owns: a drafted action IS the approval question, an
 * un-answered proposal row IS the intro question, an open `plan_offer` commitment IS the
 * plan question. A second table listing them would be a second answer to "is this still
 * open", and the two would disagree the first time a co-parent answered something in the
 * app. So this module OWNS NO STATE; it asks the modules that do and puts their answers
 * in one shape.
 *
 * WHY IT EXISTS AT ALL. A parent who is handed a keyword can be understood by a string
 * comparison. A parent who is allowed to answer in their own words can only be understood
 * against the questions actually outstanding — "yeah go ahead" means nothing in the
 * abstract and means one specific thing when exactly one thing is pending. This list is
 * what makes that reading possible, and it is also the cost control: no open question, no
 * model call (see resolve.ts).
 *
 * WHAT MAY BE IN A DESCRIPTION (rule #1). Only what HALE ITSELF put in the message it
 * sent — an action TYPE label, never a payload; the fact that an introduction is pending,
 * never who with. The descriptions go to a model, so the rule is the strictest reading:
 * nothing about another household, and nothing about this one that Hale did not already
 * text them.
 */

/**
 * The questions a parent can answer YES or NO to.
 *
 * Deliberately NOT every open thread Hale has. Three are missing and all for one reason:
 * their answer is not a polarity, so a stage that returns yes/no could only mis-answer
 * them.
 *
 *   · The IDENTITY gap-fills want a value — "yes" is not an email address. They keep their
 *     own shape-matching handlers, which read an address or a name from any wording at all
 *     and never needed a model.
 *   · The REGISTRATION check-in wants one of three outcomes ("we got in", "waitlisted
 *     #3", "missed it"), and M7 already hands anything it cannot read to the coach.
 *   · The HEALTH checkpoint's DONE half is still missing, and for the original reason: the
 *     nudge asks two things at once ("Done, or want me to add booking it to your week?"),
 *     and "yes" to the first half is genuinely unreadable — filing a checkpoint as done
 *     writes a permanent suppression and the parent never hears about that errand again.
 *     The exact-word handler still reads "done", "did it", a tick — all free, all
 *     unchanged.
 *
 * Its OFFER half, though, is now here as `checkup_offer`, and removing it was the bug
 * (2026-08-20). "Want me to add booking it to your week?" is an offer with one polarity
 * and a real writer behind it, and a parent who accepted it had their acceptance read
 * against two unrelated standing questions instead. What made it listable is that the
 * nudge now WRITES THE OFFER DOWN at send time (lib/health/offer.ts) — the question is a
 * ledger row like every other one on this list, not a fact inferred from the last message
 * Hale happened to send.
 */
export type OpenQuestionKind =
  | 'approval'
  | 'intro_optin'
  | 'intro_proposal'
  | 'plan_offer'
  | 'checkup_offer'
  | 'activity_followup'
  /**
   * The founder's own offer, standing in his own thread (lib/channel/founder/ping.ts).
   * The only question on this list whose yes writes into a DIFFERENT household than the
   * one answering, which is why it is graded the way it is below. The ping is
   * model-written.
   */
  | 'founder_welcome_offer'
  /**
   * "Reply YES when that is done, or NO if not." — the registration ladder's readiness
   * checklist and the battle plan's single re-ask (VIL-338, registration/sequence/
   * copy.ts). The only question on this list whose openness is derived from the MESSAGE
   * LEDGER rather than from a row of its own: it is open while its ask is Hale's last
   * outbound word to that parent and closed the moment anything else goes out (see
   * `OpenQuestionSources.registrationReadiness`).
   */
  | 'registration_readiness'
  /**
   * The parent authorising Hale to text the number they named and seat that person as
   * their co-parent (VIL-355, caregiver/invites.ts). Its yes is the only one on this
   * list that puts an unsolicited message on a phone belonging to somebody who has
   * never heard of Hale. The scope question is model-written, and the answer is a
   * model read.
   */
  | 'co_parent_assent'
  /**
   * "Reply YES and it goes on your week." — the offer at the end of a Gmail alert
   * (lib/integrations/email-alert-offer.ts). Its YES writes a `family_events` row that
   * the reminder scheduler and the weekly plan both read, so the parent gets a text the
   * day before something they only ever saw in an email.
   *
   * IT IS THE ONE THAT WAS MISSING. The alert shipped that sentence once with nothing
   * behind it and #649 took it away, because a parent answering it reached the coach with
   * nothing drafted — or, with one unrelated action pending, APPROVED THAT ONE. This
   * member is the other half of putting the sentence back: the question is written down
   * at send time, on a row of its own, and a YES can only ever mean it.
   */
  | 'email_alert_add'
  /**
   * "How did today go with Mia and Leo?" — the evening check-in (VIL-353,
   * channel/checkin/reply.ts). The only question on this list whose answer is not a
   * polarity at all but a sentence, which is why it is unanswerable below and why its
   * own handler reads it. Like the readiness checklist, its openness is derived from the
   * MESSAGE LEDGER rather than a row: it stands while its ask is Hale's last word to
   * that parent, and lapses at 08:00 whatever happens.
   */
  | 'evening_check_in'
  /**
   * "How did Mia get on at swim?" — the activity follow-up ASK (channel/followup/
   * run.ts), which is not the `activity_followup` promise two members above however
   * alike the names read: that one is Hale owing a family an answer, this one is Hale
   * waiting for theirs.
   *
   * IT IS THE ONE THAT WAS STEALING. The ask has gone out since VIL-231 and was never
   * listed, so `soleOpenKind` was vacuously satisfied by a single drafted approval and a
   * parent's "yes" — meant for the swim question — executed an unrelated calendar write
   * (rule #4). Like the readiness checklist and the evening check-in its openness is
   * derived from the MESSAGE LEDGER rather than a row of its own: it stands while its
   * ask is Hale's last word to that parent, and lapses at 08:00.
   */
  | 'activity_followup_ask'
  /**
   * "Is Mia home with you during the week, or at daycare?" — the weekday-care ask
   * (VIL-360, channel/weekday-care). Listed for the reason `evening_check_in` is: its
   * answer is not a polarity at all, so nothing here can resolve it, and a bare "yes"
   * near it is AMBIGUOUS and must not be spent on an unrelated drafted action. Its
   * openness is derived from the MESSAGE LEDGER — it stands while its ask is Hale's
   * last word to that parent and lapses 48h later.
   */
  | 'weekday_care'
  /**
   * "This Saturday looks open for Maya. Want one nearby find that's actually running?"
   * — the empty-Saturday ask (VIL-365). Listed for the reason `weekday_care` is: the
   * sentence is a yes/no, and a bare YES must not approve an unrelated draft. Neither
   * polarity has a writer. A yes falls through to the coach; the held candidate is
   * not delivered from here.
   */
  | 'empty_saturday'
  /**
   * "How is Little Sprouts going?" — the daycare check-in (VIL-360,
   * channel/followup/question.ts). Listed for the reason `weekday_care` and
   * `evening_check_in` are: its answer is a sentence, not a polarity.
   *
   * IT IS ALSO THE ONE THAT WAS MISSING. `sendFollowup` writes a ledger row and threads
   * the message and registers NOTHING, so before this member a bare "yes" arriving
   * after "how is daycare going?" with one drafted action pending would have executed
   * that action.
   */
  | 'daycare_followup'
  /**
   * The confirm in front of a revoke (VIL-352 round 6, email/forward-request.ts).
   * The question is model-written.
   *
   * THE ONLY YES ON THIS LIST THAT DESTROYS SOMETHING. Every other one writes, sends or
   * discloses; this one nulls a credential, and the parent cannot get it back — a fresh
   * token is a DIFFERENT address they have to go and re-enter in their mail filter. That
   * is D17's definition of hard-to-reverse, and it is why the turn-off half stopped
   * acting on its own reading and started asking. Five rounds of regex could not tell
   * "should I turn off my forwarding address?" from an instruction; a question can.
   *
   * Ledger-derived like the two above it, and per-PARENT.
   */
  | 'forward_address_revoke';

/**
 * How much certainty an answer to this class needs before it is acted on.
 *
 * `consequential` is D17's line drawn in code: a cross-household DISCLOSURE and a change
 * to a real calendar are the two answers whose wrong reading cannot be shrugged off, so
 * they need the resolver to be sure AND to have named which question it is sure about.
 * `ordinary` covers the answers whose wrong reading costs a message nobody wanted.
 */
export type QuestionGrade = 'consequential' | 'ordinary';

const GRADE: Record<OpenQuestionKind, QuestionGrade> = {
  // Executes something the parent cannot see and needs an undo.
  approval: 'consequential',
  // Discloses a household to another household.
  intro_proposal: 'consequential',
  // Turns discoverability on. Nothing is shared by it, and it is revocable in a sentence.
  intro_optin: 'ordinary',
  // Three texts of parenting advice.
  plan_offer: 'ordinary',
  // Drafts an appointment reminder and holds it for approval. Nothing is executed and
  // nothing is disclosed, so a wrong reading costs one draft the parent can decline.
  checkup_offer: 'ordinary',
  // Never reached — nothing resolves an activity promise (see KIND_ANSWERABLE). The
  // Record forces a choice anyway, and `ordinary` is the honest one: if a polarity ever
  // did get somewhere to go, the worst it could cost is one text nobody wanted.
  activity_followup: 'ordinary',
  // Texts a household that is NOT the one answering. Nothing is disclosed about them and
  // nothing is executed, but a wrong reading is still an unsolicited message to a stranger
  // sent in a person's name — the same class of cost as an introduction, so the same grade.
  founder_welcome_offer: 'consequential',
  // Records what the parent said about their own portal setup, on their own account.
  // Nothing is disclosed, nothing is executed, and every sentence downstream attributes
  // it back to them ('You told me ...'), so a wrong reading costs one clause that still
  // names its source. `ordinary` is also what lets a hedged "yeah I think so" be
  // recorded at medium confidence instead of costing a clarifying round trip on the
  // three days when the parent is actually doing the work.
  registration_readiness: 'ordinary',
  // Texts a number nobody has consented for, in the answering parent's name, and seats
  // whoever replies with the whole family surface. The same class of cost as an
  // introduction and then some — so the same grade.
  co_parent_assent: 'consequential',
  // Writes a real entry on the family's week and materializes reminders off it. Nothing
  // is executed and nothing is disclosed, but this Record's own line is "a change to a
  // real calendar" — the grade an approval carries for exactly this — and a wrong reading
  // costs a text the day before something that is not happening.
  email_alert_add: 'consequential',
  // Never reached — nothing resolves an evening check-in (see KIND_ANSWERABLE). The
  // Record forces a choice anyway, and `ordinary` is the honest one: a wrong reading
  // could at most cost one acknowledgment nobody wanted.
  evening_check_in: 'ordinary',
  // Never reached — nothing resolves the activity ask either (see KIND_ANSWERABLE). The
  // Record forces a choice, and `ordinary` is the honest one: the ask executes nothing
  // and discloses nothing, so a wrong reading could at most cost one reply.
  activity_followup_ask: 'ordinary',
  // Never reached either (see KIND_ANSWERABLE): the answer is an either/or, not a
  // polarity. `ordinary` is the honest choice — the write it stands in front of is a
  // memory fact about this household's own week, disclosed to nobody.
  weekday_care: 'ordinary',
  // Never reached: neither polarity delivers the held Saturday find. `ordinary` is
  // the honest choice — a wrong reading could at most cost one reply.
  empty_saturday: 'ordinary',
  // Never reached either: nothing resolves it. `ordinary` is the honest choice - the
  // answer is a sentence the coach reads, and nothing is written from a polarity.
  daycare_followup: 'ordinary',
  // DESTROYS a credential the parent cannot get back — every filter they have set up
  // stops working and the replacement is a different address. Nothing else on this list
  // is less undoable, so nothing else has a stronger claim on this grade.
  forward_address_revoke: 'consequential',
};

export function questionGrade(kind: OpenQuestionKind): QuestionGrade {
  return GRADE[kind];
}

/** Polarities a question of this CLASS could have somewhere to put. A `no` to an offer
 * has no writer — the offer simply lapses — so a resolver-no there is not an answer this
 * system can record, and the turn goes to the coach, which can say something true. */
const KIND_ANSWERABLE: Record<OpenQuestionKind, Answerable> = {
  approval: { yes: true, no: true },
  intro_optin: { yes: true, no: true },
  intro_proposal: { yes: true, no: true },
  plan_offer: { yes: true, no: false },
  checkup_offer: { yes: true, no: false },
  // NEITHER POLARITY, and this is the one entry on the list that is not a question.
  //
  // An activity promise is Hale saying "I'll come back to you", which asks for nothing:
  // there is no yes that makes it more true and no no that has a writer, and the sweep
  // discharges it whatever the parent does. It is LISTED anyway, because the list is
  // what `soleOpenKind` reads to decide whether a bare "yes" is ambiguous — and on
  // 2026-08-20 a parent's "Yes, please", said while Hale was holding exactly this kind of
  // promise, was claimed by an unrelated flagged calendar draft and answered with a line
  // about Hale's own review. A promise Hale is holding makes a bare affirmative
  // ambiguous, whether or not it is the thing being answered, so the honest reading is to
  // list it and let the turn fall through to the coach — which is handed the subject and
  // can say something true about it.
  activity_followup: { yes: false, no: false },
  // BOTH polarities, unlike the two offers above, because both have a writer: a yes sends
  // the note, and a no VOIDS the offer with its own reason rather than leaving it to lapse
  // (lib/channel/founder/reply.ts). An offer whose no went nowhere would be one the
  // founder could only get rid of by ignoring it for two days.
  founder_welcome_offer: { yes: true, no: true },
  // BOTH polarities, because a NO is a FACT this feature records rather than an offer
  // lapsing: it writes `readiness_ready = false`, and the evening-before plan carries
  // "You have not told me the setup is done" because of it. A no-answerable readiness
  // question would drop the one answer the parent is most likely to have to give.
  registration_readiness: { yes: true, no: true },
  // BOTH polarities: the yes sends the one message, and the no CLOSES the invite with
  // its own terminal state rather than leaving it to lapse — a parent who changes their
  // mind about texting their partner should not have to wait 72 hours for it.
  co_parent_assent: { yes: true, no: true },
  // BOTH polarities, unlike the offers above: the no RESOLVES the offer as declined and
  // says so, rather than leaving it to lapse. A parent who says no to a school email they
  // are not interested in should not go on having it counted as a question Hale is
  // waiting on for the rest of the day.
  email_alert_add: { yes: true, no: true },
  // NEITHER POLARITY, the `activity_followup` reading for a different reason: the answer
  // to "how did today go" is a sentence, and a yes-or-no resolver could only ever
  // mis-read one. Pace is not a keyword. It is LISTED anyway, because the list is what
  // `soleOpenKind` reads: a question Hale is holding makes a bare affirmative ambiguous
  // whether or not it is the thing being answered.
  evening_check_in: { yes: false, no: false },
  // NEITHER POLARITY, the `activity_followup` reading for the third time and the
  // strictest of the three: the answer to "how did it go" is a sentence about a morning,
  // and there is no writer behind a yes or a no. What LISTING it buys is the only thing
  // it needs to buy — `soleOpenKind` stops treating a household with an unanswered swim
  // question as a household with nothing open, so a bare affirmative falls through to
  // the coach instead of approving whatever happens to be drafted.
  activity_followup_ask: { yes: false, no: false },
  // NEITHER POLARITY, and here it is the whole point rather than a consequence. The ask
  // is an EITHER/OR - "home with you during the week, or at daycare?" - so a bare "yes"
  // means nothing, and a resolver that bound one to this kind would be guessing at a
  // fact that changes what Hale offers a household for months. The words that DO settle
  // it are read by a deterministic grammar at a non-claiming gate, which needs no model.
  // It is LISTED so a bare affirmative near it is ambiguous for everything else.
  weekday_care: { yes: false, no: false },
  // NEITHER POLARITY. The locked sentence is a yes/no, and that is why it is listed:
  // a bare YES near it must stay ambiguous. There is no writer behind either word.
  // The candidate that grounded the ask is not delivered from a yes.
  empty_saturday: { yes: false, no: false },
  // NEITHER POLARITY, the `activity_followup` reading exactly: a check-in is Hale
  // asking how something went, which has no yes that makes it more true and no no with
  // a writer behind it. Listed so a bare affirmative near it is ambiguous - which is
  // the whole reason this member exists.
  daycare_followup: { yes: false, no: false },
  // BOTH polarities, and the NO has a real writer rather than a lapse: it sends the
  // sentence that says the address is still on, and THAT outbound is what closes the
  // question (the openness is derived from who spoke last). A no-answerable confirm would
  // leave a declined revoke standing for the rest of its window, waiting for the parent's
  // next unrelated affirmative.
  forward_address_revoke: { yes: true, no: true },
};

export interface Answerable {
  yes: boolean;
  no: boolean;
}

/**
 * WHICH POLARITIES THIS PARTICULAR QUESTION CAN TAKE, RIGHT NOW.
 *
 * Per-question rather than per-class, and that is the second half of the 2026-08-20 fix.
 * A drafted action that has not cleared the reviewer (rule #3) is a real open question —
 * the parent can still say "drop it" — but its YES is refused by `approveDraftedAction`
 * whatever the parent says. Listing it as yes-answerable meant the resolver could bind an
 * acceptance to a row the mutator was always going to refuse, and the parent got a
 * sentence about Hale's internal review in place of an answer.
 *
 * So answerability is READ OFF THE ROW, at the one place the rows are read. A question
 * whose polarity has nowhere to go never resolves (resolve.ts returns `not_answerable`),
 * and the turn goes to the coach, which can say something true about it.
 */
export function answerable(question: OpenQuestion, polarity: 'yes' | 'no'): boolean {
  return question.answerable[polarity];
}

export interface OpenQuestion {
  /**
   * Stable, and stable across the two reads this turn makes of it: the row's own id where
   * a row exists (an action, a proposal, a commitment), and a derived key where the
   * question is the ABSENCE of a row. Never an ordinal — a position in a list can be
   * renumbered between the message and the answer, and an id cannot.
   */
  id: string;
  kind: OpenQuestionKind;
  /** One neutral line, from Hale's own ask — what the RESOLVER is shown. */
  description: string;
  /**
   * The same question as a short noun phrase, for the one sentence a PARENT may read
   * ("Which one - the swim class move, or meeting the family nearby?").
   *
   * A second field rather than a reused one because the two readers want opposite things.
   * A model reads better with a full line; a text message reads worse with one, and
   * splicing "A student vaccine record check is due on ICON." into a list of choices
   * produces a sentence no person would send. Both are Hale's own words either way.
   */
  subject: string;
  /** What answering it could actually DO, read off the row — see {@link answerable}. */
  answerable: Answerable;
  /**
   * When this ask was last put in front of the parent, off the owning row, or null where
   * no source threads it (an approval draft). Null is a fact, not a default: it says
   * recency CANNOT be established, which disables both recency preferences for the whole
   * list (see {@link newestSolicitedKind} and {@link latestAsked}).
   */
  askedAt: Date | null;
  /** True when this class's ask PRINTS an explicit keyword instruction ("Reply YES ...")
   * — see {@link SOLICITED}. */
  solicited: boolean;
  /**
   * VIL-513. Set on a calendar offer that is the parent's question about one
   * reviewer-approved `calendar_add`. A YES on this offer approves that action.
   * Not shown to the resolver — the offer's own description is.
   * A YES reads this. An unapproved draft must not be placed here.
   */
  approvesActionId?: string;
  /**
   * VIL-525. The unapproved draft this offer hid. A NO declines it so the next
   * turn does not list it again. A YES does not read it and does not approve it.
   * When several unapproved drafts share the occasion, this is the first and
   * {@link declinesActionIds} is every one of them.
   */
  declinesActionId?: string;
  /** Every unapproved draft a NO to this offer declines. A YES does not read it. */
  declinesActionIds?: readonly string[];
  /** VIL-792. Set on an offer read off a photo or a PDF: what Hale writes while it stands
   * may repeat the page. Not shown to the resolver. */
  readFromPage?: true;
}

/**
 * Which classes' asks are an explicit question a bare yes answers. The plan offer,
 * the registration readiness ask, and the email-alert add ask in a sentence ("Want me
 * to...?") and stay solicited: a parent answering with a bare yes is doing what the
 * last message asked. On 2026-08-28 (ads-week audit) that yes fell to an older open
 * question instead. Per CLASS, never per caller, the same way the outbound gate types
 * urgency — a solicited flag at a call site could not widen this.
 *
 * The founder ping, the co-parent scope question, and the forwarding-address revoke
 * are written by the model and name no token. Marking them solicited would hand a
 * bare yes to a question whose words are no longer a keyword instruction.
 */
const SOLICITED: Record<OpenQuestionKind, boolean> = {
  approval: false,
  intro_optin: false,
  intro_proposal: false,
  plan_offer: true,
  checkup_offer: false,
  activity_followup: false,
  founder_welcome_offer: false,
  // The readiness leg asks 'Want me to know when that is done?' (registration/sequence/copy.ts).
  registration_readiness: true,
  // The scope question is model-written and names no token.
  co_parent_assent: false,
  // The alert asks "Want me to add it to your week?" and it is the last
  // thing Hale said (integrations/email-alert.ts). A BOOKING alert ends differently —
  // "Want it on your calendar?" — and the flag's value is still correct, because
  // `newestSolicitedKind` reads this boolean rather than the string. The model
  // reads the parent's answer. The comment is the evidence for the value, so it has
  // to name both endings rather than only the one it was written for.
  email_alert_add: true,
  // FALSE. The evening check-in prints no keyword. Marking it solicited would hand
  // `newestSolicitedKind` the newest question in the product on most evenings, so a bare
  // YES meant for an approval draft would be claimed by a diary entry.
  evening_check_in: false,
  // FALSE, for the evening check-in's reason exactly: the composed ask prints no keyword
  // (`not_one_question` is a refusal and the voice writes a question, not a menu), and
  // marking it solicited would hand `newestSolicitedKind` the newest question in the
  // product on the evenings it goes out — so a bare YES meant for a drafted approval
  // would be claimed by an activity nobody can answer yes to.
  activity_followup_ask: false,
  // The ask prints no keyword at all - it ends in a question mark, not an instruction.
  weekday_care: false,
  // The ask prints no keyword. Marking it solicited would hand a bare YES to a
  // question that delivers nothing.
  empty_saturday: false,
  // The ask prints no keyword; the composer is forbidden a second sentence, let alone
  // an instruction.
  daycare_followup: false,
  // FALSE. The confirm is model-written and names no token. The handler still
  // requires every open question to be this one, so a bare yes is not a revoke
  // unless the consent reader says so and nothing else is open.
  forward_address_revoke: false,
};

/**
 * The kind a bare affirmative binds to by RECENCY: the newest ask, when — and only when
 * — every open question's ask time is known, the top is not a tie, and that newest ask
 * is a solicited-keyword one. Everything else returns null and the 2026-08-13 rule
 * stands (nobody claims; the resolver reads or Hale asks in a sentence).
 *
 * The undated guard is deliberate, not a shortcut: an approval draft carries no ask
 * time here, and a bare YES near an open approval is exactly the coin flip the old
 * priority order resolved in favour of the expensive outcome. Recency that cannot be
 * established is not recency.
 */
export function newestSolicitedKind(questions: readonly OpenQuestion[]): OpenQuestionKind | null {
  const newest = newestAsks(questions);
  if (newest?.length !== 1) return null;
  const [only] = newest as [OpenQuestion];
  return only.solicited ? only.kind : null;
}

/**
 * VIL-302 · THE ASK THE PARENT IS REPLYING TO: the open questions Hale asked most
 * recently, or null when recency may not decide.
 *
 * On 2026-08-20 Hale offered an introduction, later answered a search with an offer to
 * add the find, and the founder's "yes" was bound to the introduction. A parent who says
 * a bare yes is answering the last thing Hale asked, so when the whole open list cannot
 * place their words (`ambiguous`), the router reads them again against this subset.
 *
 * `offList` is Hale's last text about each lane whose asks are not on this list (the
 * sign-up lane's: DeterministicHandler.offListAsks). They are ranked with the open
 * questions by the one rule, {@link newestAsks}: when one of them is the newest, or ties
 * it, no open question is preferred and the answer reaches that lane, which takes it only
 * by the same rule.
 *
 * Every ask on the top tie is kept, so two offers in one message still reach the reader
 * together and a bare yes between them is ambiguous: Hale asks which. Null when any ask
 * is undated (an approval draft is: its draft time is not when it was put to the
 * parent), when nothing on the list is older than the newest, because then there is
 * nothing to prefer it over, and when the newest ask and an older one are both
 * consequential: a household disclosure and a calendar write are not picked between by
 * which came last, so Hale asks.
 */
export function latestAsked(
  questions: readonly OpenQuestion[],
  offList: readonly Asked[],
): readonly OpenQuestion[] | null {
  const newest = newestAsks<Asked>([...questions, ...offList]);
  if (!newest || newest.some((ask) => offList.includes(ask))) return null;
  const top = questions.filter((question) => newest.includes(question));
  if (top.length === questions.length) return null;
  const consequential = (question: OpenQuestion) => GRADE[question.kind] === 'consequential';
  const olderConsequential = questions.some(
    (question) => !top.includes(question) && consequential(question),
  );
  if (olderConsequential && top.some(consequential)) return null;
  return top;
}

/**
 * VIL-302 · whether an ask off the open-question list (the sign-up lane's last text) keeps a
 * reply the reader placed on an open question from binding it: that off-list ask is the
 * newest of all the parent's asks, or ties the newest, or some ask's time is not known.
 * False when no ask is off the list.
 */
export function offListOutranks(
  questions: readonly OpenQuestion[],
  offList: readonly Asked[],
): boolean {
  if (offList.length === 0) return false;
  const newest = newestAsks<Asked>([...questions, ...offList]);
  return newest === null || newest.some((ask) => offList.includes(ask));
}

/**
 * Two asks whose sends were recorded this close together are a tie. Carriers deliver texts
 * sent seconds apart in either order, so the parent cannot know which came last.
 */
export const ASK_TIE_WINDOW_MS = 10_000;

/** Anything Hale asked a parent, with when it was put to them. Null: not known. */
export interface Asked {
  readonly askedAt: Date | null;
}

/**
 * VIL-302 · THE NEWEST-ASK RULE, the one every lane ranks by: every ask whose send was
 * recorded less than {@link ASK_TIE_WINDOW_MS} before the newest one's (the newest tie), or
 * null when the list is empty or any ask time is unknown. Recency that cannot be
 * established is not recency, and two asks this close are not an order either.
 */
export function newestAsks<T extends Asked>(asks: readonly T[]): T[] | null {
  if (asks.length === 0) return null;
  const times: number[] = [];
  for (const ask of asks) {
    if (ask.askedAt === null) return null;
    times.push(ask.askedAt.getTime());
  }
  const newest = Math.max(...times);
  return asks.filter((_, index) => newest - (times[index] as number) < ASK_TIE_WINDOW_MS);
}

/**
 * The printable phrase per class. Fixed, except for the two kinds a family can hold
 * SEVERAL of at once — drafted approvals and email-alert offers — where telling them
 * apart is the entire point of the question, so each carries its own row's phrase
 * instead (`namedApprovals`, `emailAlertOfferSubject`).
 */
const SUBJECT: Record<Exclude<OpenQuestionKind, 'approval' | 'email_alert_add'>, string> = {
  intro_optin: 'introductions to other Hale families nearby',
  intro_proposal: 'meeting the family nearby',
  plan_offer: 'the plan I offered',
  checkup_offer: 'booking that visit',
  activity_followup: 'what I said I would come back to you about',
  founder_welcome_offer: 'sending your welcome note to the new family',
  registration_readiness: 'getting set up for the registration morning',
  // No name in it, deliberately: the parent typed a number and a first name, and this
  // phrase can end up in a list Hale prints back (rule #1 — nothing about the person on
  // the other end of an invite they have not answered).
  co_parent_assent: 'texting your co-parent',
  // No child name, deliberately: this phrase can end up in a list Hale prints back, and
  // the ask itself is the only place the names belong (rule #1).
  evening_check_in: 'how today went',
  // No child name and no activity title, deliberately: this phrase can end up in a list
  // Hale prints back, and the title is family calendar content the ask itself already
  // carried to the one phone it was sent to (rule #1).
  activity_followup_ask: 'how that activity went',
  // No child name, deliberately: this phrase can end up in a list Hale prints back, and
  // the ask itself is the only place the name belongs (rule #1).
  weekday_care: 'how your weeks are covered',
  // No child name: this phrase can end up in a list Hale prints back (rule #1).
  empty_saturday: 'a nearby Saturday find',
  // No provider name and no child name: this phrase can end up in a list Hale prints
  // back, and the ask itself is the only place either belongs (rule #1).
  daycare_followup: 'how daycare is going',
  // The credential is never in the phrase — this can be printed back in a "Which one -
  // ...?" sentence, and an address in one would be a secret re-sent to a thread that may
  // not be the one it was minted for (rule #1).
  forward_address_revoke: 'turning off your forwarding address',
};

/**
 * MAY A BARE AFFIRMATIVE EXECUTE THIS KIND, RIGHT NOW?
 *
 * Only when every open question is of that one kind. This is the approvals module's own
 * first decision — "an ambiguous affirmative never executes" — finally applied across all
 * of them instead of within one.
 *
 * IT BECAME NECESSARY THE MOMENT THE ASKS STOPPED PRINTING KEYWORDS. The intro card used
 * to end "Reply YES INTRO", and that two-word answer is what kept a bare "yes" out of the
 * intro question entirely — the approvals grammar could own every bare affirmative safely
 * precisely because the intro lane had its own vocabulary. Composing the card removed the
 * disambiguator and left the priority rule behind it, so a parent answering "Want me to
 * introduce you?" with "yes" would have approved an unrelated calendar write. Consent
 * applied to the wrong question (rule #4), and no test caught it because every handler
 * still behaved exactly as documented.
 *
 * WHAT REPLACES THE PRIORITY RULE IS ASKING. The old order (approvals beat health beat
 * plans) was a tie-break invented when Hale had no way to ask which; it always resolved a
 * coin flip in favour of the most expensive wrong answer being possible. Now the turn
 * falls through to the resolver, which either recognises which question the words name or
 * returns `ambiguous` and Hale asks in one sentence. Slower by one round trip, and it
 * cannot execute the wrong thing.
 *
 * An ORDINAL is exempt and is not routed here: "yes 2" cannot be conversation and cannot
 * be an answer to anything but a numbered list.
 *
 * `kind: null` is for a handler that owns no TRACKED question. Nothing in the shipped
 * chain passes it any more — the health checkpoint was the last one, and its offer half is
 * now a listed kind — but it stays because it is the correct reading for a handler that
 * claims a bare word off state this module does not model: any open question at all makes
 * that word ambiguous for it.
 *
 * An EMPTY list is vacuously true, and that is the correct reading rather than a
 * convenience: with nothing outstanding there is nothing for a bare "yes" to be ambiguous
 * WITH, and each handler still has to find something of its own to act on.
 */
export function soleOpenKind(
  questions: readonly OpenQuestion[],
  kind: OpenQuestionKind | null,
): boolean {
  // The one exception to "every question must be of this kind": the parent is doing
  // exactly what the newest message told them to do (ads-week audit, 2026-08-28) —
  // see {@link newestSolicitedKind} for how narrow the claim is.
  if (kind !== null && newestSolicitedKind(questions) === kind) return true;
  return questions.every((question) => question.kind === kind);
}

export interface OpenQuestionReader {
  open(
    database: Database,
    input: {
      familyId: string;
      parentUserId: string;
      now: Date;
      channelMessageId?: string;
      /**
       * Where the reply is being read. A draft is hidden behind a calendar offer
       * only on the direct thread, which is where that offer was made. A group
       * turn keeps the draft: the offer is private, and the group still has to
       * be able to approve the plan it was asked.
       */
      surface?: 'direct' | 'group';
    },
  ): Promise<OpenQuestion[]>;
}

/** A stalled reader degrades to "not open". A thrown reader still fails the turn. */
export interface OpenQuestionReaderOptions {
  timeoutMs?: number;
  onReaderTimeout?: (info: {
    reader: string;
    familyId: string;
    parentUserId: string;
    channelMessageId?: string;
  }) => Promise<void> | void;
}

/**
 * The per-kind readers, injected — each one the function the OWNING module already
 * exports, so this file adds no second opinion about whether anything is open.
 *
 * Every `askedAt` is when the outbound row that carried the ask recorded its send
 * (`channel_messages.send_recorded_at`, channel/ledger.ts `sendRecordedAt`), the one clock
 * every ask of every lane is ranked by (VIL-302), or null when that is not known.
 */
export interface OpenQuestionSources {
  /** The approvals spine's own pending list, oldest first. */
  pendingApprovals(database: Database, familyId: string): Promise<PendingAction[]>;
  /** The discoverability ask, when it was delivered to this parent and carries no answer
   * yet, or null. */
  introOptInOpen(
    database: Database,
    input: { familyId: string; parentUserId: string },
  ): Promise<{ askedAt: Date | null } | null>;
  /** The proposal this parent may answer right now, or null, dated by the card that was
   * delivered to this parent on their family's side of the pair. */
  introProposal(
    database: Database,
    familyId: string,
    parentUserId: string,
    now: Date,
  ): Promise<{ id: string; askedAt: Date | null } | null>;
  /** The live, unexpired plan offer, or null, dated by the message that carried it. */
  planOffer(
    database: Database,
    familyId: string,
    now: Date,
  ): Promise<{ id: string; summary: string; askedAt: Date | null } | null>;
  /** The live, unexpired health-checkpoint booking offer, or null. */
  checkupOffer(
    database: Database,
    familyId: string,
    now: Date,
  ): Promise<{ id: string; summary: string; askedAt: Date | null } | null>;
  /**
   * The founder's live, unexpired welcome offer, or null. Null for every other family in
   * the product by construction — the row is only ever written against his.
   */
  founderWelcomeOffer(
    database: Database,
    familyId: string,
    now: Date,
  ): Promise<{ id: string; summary: string; askedAt: Date | null } | null>;
  /**
   * The activity follow-up Hale still owes this family, or null.
   *
   * NO `now`, unlike the two offers, and the omission is deliberate: they stop being
   * ANSWERABLE when their moment passes, while a promise does not stop being OWED by
   * getting late. It stays here until the sweep keeps it or a cancellation voids it.
   */
  activityPromise(
    database: Database,
    familyId: string,
  ): Promise<{ id: string; summary: string; askedAt: Date | null } | null>;
  /**
   * The registration ladder's readiness checklist, while its ask is still Hale's LAST
   * WORD to this parent — or null.
   *
   * NO ROW AND NO COLUMN BEHIND IT, unlike every source above, and the reason is the
   * one this module's own header states: openness is already implied by state somebody
   * owns, and here that state is the message ledger. The reader (registration/sequence/
   * prepare-reply.ts) asks two questions of it — when did the ask last go out, and has
   * anything gone out since — and a question that stayed open for its own three-day
   * interval would have claimed the "yes" a parent said to the coach's own prose
   * question in the middle of it.
   *
   * Dated by the NEWEST ask, so the battle plan's re-ask the evening before outranks an
   * older solicited question rather than losing to it.
   */
  registrationReadiness(
    database: Database,
    familyId: string,
    parentUserId: string,
    now: Date,
  ): Promise<{ id: string; summary: string; askedAt: Date | null } | null>;
  /**
   * The co-parent invite THIS parent still owes a yes/no on, or null (VIL-355).
   *
   * Per-PARENT rather than per-family, like the intro opt-in and for the same reason:
   * the scope question was put to the parent who typed the number, and nobody else in
   * the household may answer it — a co-parent's "yes" must not authorise a disclosure
   * they were never asked about.
   */
  coParentAssent(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null } | null>;
  /**
   * The email alerts this parent has not answered — a LIST, unlike every other offer
   * here, because the outbound gate permits three a day and each one asks about a
   * different occasion. Listing them all is what makes a bare affirmative ambiguous
   * between two of them rather than silently binding to one.
   *
   * Per-PARENT, like the intro opt-in and the co-parent scope question: the offer was put
   * to one phone, and a co-parent who never saw the text must not be able to answer it.
   * The TTL is applied inside the reader, so a lapsed offer is never listed.
   *
   * Each row brings its OWN `subject` as well as its summary, for the reason approvals
   * do: a single fixed phrase would print "Which one - X, or X?" the moment two are
   * standing, and a word pick cannot land on a subject the other one also says.
   */
  emailAlertOffers(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date; channelMessageId?: string },
  ): Promise<
    ReadonlyArray<{
      id: string;
      summary: string;
      subject: string;
      askedAt: Date | null;
      /** The occasion, so a matching calendar draft is the same question. */
      title?: string;
      startsAt?: string;
      readFromPage?: true;
    }>
  >;
  /**
   * The evening check-in, while its ask is Hale's last word to this parent and the
   * morning has not come — or null (VIL-353, channel/checkin/reply.ts).
   *
   * Per-PARENT like the intro opt-in and the co-parent assent: the question went to one
   * phone, and a co-parent's evening is not the one Hale asked about.
   */
  eveningCheckIn(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null } | null>;
  /**
   * The activity follow-up ask, while it is Hale's last word to this parent and the
   * morning has not come — or null (channel/followup/ask-open.ts).
   *
   * Per-PARENT like the evening check-in and for the same reason, with one extra: the
   * ask goes to the household's PRIMARY parent only, so a co-parent's text is never an
   * answer to it.
   */
  activityFollowupAsk(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null } | null>;
  /**
   * The weekday-care ask, while it is Hale's last word to this parent and inside its
   * 48h window — or null (VIL-360, channel/weekday-care/question.ts).
   *
   * Per-PARENT like the evening check-in and for the same reason: the question went to
   * one phone. Ledger-derived like it too, so there is no row to keep in step.
   */
  weekdayCare(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null; scope?: string } | null>;
  /**
   * The empty-Saturday ask, while it is Hale's last word to this parent and inside
   * its 48h window — or null (VIL-365, channel/nudge/empty-saturday-question.ts).
   */
  emptySaturday(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null } | null>;
  /**
   * The daycare follow-up, while its ask is Hale's last word to this parent and inside
   * its window — or null (VIL-360, channel/followup/question.ts).
   *
   * Per-PARENT, because the follow-up lane sends to one seat.
   */
  daycareFollowup(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null } | null>;
  /**
   * The forwarding-address revoke confirm this parent has not answered, or null
   * (VIL-352 round 6, email/forward-request.ts).
   *
   * Ledger-derived like the two readers above, and per-PARENT for their reason: the
   * confirm went to one phone. Its fifteen-minute window is applied INSIDE the reader, so
   * a lapsed confirm is never listed, never named in a clarifying sentence and never
   * resolved — the discipline every offer on this list keeps.
   *
   * UNLIKE the two above it, what ends it is one of its own two receipts rather than
   * Hale's next sentence (round 7). The list is what a clarifying menu is built from, so
   * a question that closed when Hale asked WHICH QUESTION THE PARENT MEANT was offered on
   * a menu and then could not be picked. The last-word rule still guards the bare word,
   * inside the handler that reads one (handlers.ts).
   */
  forwardAddressRevoke(
    database: Database,
    input: { familyId: string; parentUserId: string; now: Date },
  ): Promise<{ id: string; askedAt: Date | null } | null>;
}

/**
 * Every open question, read in parallel.
 *
 * APPROVALS ARE LISTED INDIVIDUALLY, up to the same ceiling a numbered list used to print.
 * They have to be: with two drafted changes open, "yes to the swim one" is only resolvable
 * if the swim one is a thing that can be named. The ceiling is {@link MAX_LISTED_APPROVALS}
 * and comes from the same constant the ordinal grammar reads, so a question the resolver
 * can be told about is exactly a question a parent could have been shown.
 *
 * A FAILING READER IS NOT AN EMPTY LIST. It throws, and the turn defers into the queue's
 * own backoff, because "no questions are open" is the answer that sends a parent's yes to
 * the coach — and a coach that has been told nothing is pending will say so.
 */

interface ReaderTask<T> {
  name: string;
  empty: T;
  run: () => Promise<T>;
}

function readerTask<T>(name: string, empty: T, run: () => Promise<T>): ReaderTask<T> {
  return { name, empty, run };
}

/**
 * How many of the pool's ten connections one turn's readers use. They used to start all
 * at once, which opened every connection there was, and the reader left with the last
 * one is the only reader that ever stalled in Production (VIL-781).
 */
const READER_CONNECTIONS = 6;

/** A drizzle transaction exposes rollback. The pool does not. One connection
 * cannot run the readers concurrently without pipelining them. */
function onOneConnection(database: unknown): boolean {
  return typeof (database as { rollback?: unknown }).rollback === 'function';
}

async function settleReaders<const T extends readonly ReaderTask<unknown>[]>(
  database: unknown,
  tasks: T,
  timeoutMs: number,
  onTimeout: (reader: string) => Promise<void>,
): Promise<{ [K in keyof T]: T[K] extends ReaderTask<infer V> ? V : never }> {
  const runOne = async <V>(task: ReaderTask<V>): Promise<V> => {
    try {
      return await withTimeout(task.run(), timeoutMs, READER_TIMEOUT);
    } catch (err) {
      if (!isCallTimeout(err)) throw err;
      await onTimeout(task.name);
      return task.empty;
    }
  };

  const out: unknown[] = new Array(tasks.length);
  const waiting = tasks.entries();
  const lane = async () => {
    for (const [at, task] of waiting) out[at] = await runOne(task);
  };
  const lanes = onOneConnection(database) ? 1 : READER_CONNECTIONS;
  for (const settled of await Promise.allSettled(Array.from({ length: lanes }, lane))) {
    if (settled.status === 'rejected') throw settled.reason;
  }
  return out as { [K in keyof T]: T[K] extends ReaderTask<infer V> ? V : never };
}

/**
 * A STALLED READER IS. One query that never returns used to hold all seventeen, and
 * the turn with them: Promise.all on a single reserved connection pipelines every
 * statement, Postgres finishes the first and waits in ClientRead, and the client
 * waits forever. Each reader now has its own budget. A timeout is "not open" for
 * that one question. Inside a transaction (one connection — `rollback` is the
 * tell) they run one at a time, so they cannot pipeline onto that connection.
 */
export function createOpenQuestionReader(
  sources: OpenQuestionSources,
  options: OpenQuestionReaderOptions = {},
): OpenQuestionReader {
  return {
    async open(database, input) {
      const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
      const tasks = [
        readerTask(
          'pendingApprovals',
          [] as Awaited<ReturnType<OpenQuestionSources['pendingApprovals']>>,
          () => sources.pendingApprovals(database, input.familyId),
        ),
        readerTask('introOptIn', null, () =>
          sources.introOptInOpen(database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
          }),
        ),
        readerTask('introProposal', null, () =>
          sources.introProposal(database, input.familyId, input.parentUserId, input.now),
        ),
        readerTask('planOffer', null, () => sources.planOffer(database, input.familyId, input.now)),
        readerTask('checkupOffer', null, () =>
          sources.checkupOffer(database, input.familyId, input.now),
        ),
        readerTask('activityPromise', null, () =>
          sources.activityPromise(database, input.familyId),
        ),
        readerTask('founderWelcomeOffer', null, () =>
          sources.founderWelcomeOffer(database, input.familyId, input.now),
        ),
        readerTask('registrationReadiness', null, () =>
          sources.registrationReadiness(database, input.familyId, input.parentUserId, input.now),
        ),
        readerTask('coParentAssent', null, () => sources.coParentAssent(database, input)),
        readerTask(
          'emailAlertOffers',
          [] as Awaited<ReturnType<OpenQuestionSources['emailAlertOffers']>>,
          () => sources.emailAlertOffers(database, input),
        ),
        readerTask('eveningCheckIn', null, () => sources.eveningCheckIn(database, input)),
        readerTask('activityFollowupAsk', null, () => sources.activityFollowupAsk(database, input)),
        readerTask('weekdayCare', null, () => sources.weekdayCare(database, input)),
        readerTask('emptySaturday', null, () => sources.emptySaturday(database, input)),
        readerTask('daycareFollowup', null, () => sources.daycareFollowup(database, input)),
        readerTask('forwardAddressRevoke', null, () =>
          sources.forwardAddressRevoke(database, input),
        ),
      ] as const;

      const [
        approvals,
        optIn,
        proposal,
        offer,
        checkup,
        promise,
        welcome,
        readiness,
        assent,
        emailOffers,
        evening,
        activityAsk,
        weekdayCare,
        emptySaturday,
        daycareFollowup,
        revokeConfirm,
      ] = await settleReaders(database, tasks, timeoutMs, async (reader) => {
        try {
          await options.onReaderTimeout?.({
            reader,
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            channelMessageId: input.channelMessageId,
          });
        } catch {
          // The timeout is already the outcome. Recording it must not fail the turn.
        }
      });

      // VIL-513. A reviewer-approved calendar add that a standing coach offer already
      // asks about is that offer, not a second question. Leaving both up makes a bare
      // YES ambiguous, the approval handler declines to claim, and the coach drafts
      // the same add again.
      //
      // VIL-525. Every unapproved draft of that same occasion (a close clock, not
      // merely the same day) is hidden. Only private drafts: a household-group add of
      // the same start is the group's own plan. A NO declines every private one. A YES does not approve
      // any of them: they are not `approvesActionId`.
      //
      // Only on the thread where the offer was made. A group-plan draft with the same
      // title stays on the group list, or the group's YES has nothing to approve.
      const approvesByOffer = new Map<string, string>();
      const declinesByOffer = new Map<string, readonly string[]>();
      const hiddenDrafts = new Set<string>();
      // A private offer never pairs with a household-group add (VIL-525): that draft is
      // the group's question, answered in the group.
      const privateApprovals = approvals.filter((action) => !action.groupPlan);
      if (input.surface !== 'group') {
        for (const offer of emailOffers) {
          if (!offer.title || !offer.startsAt) continue;
          const match = matchApprovedCalendarAdd(privateApprovals, {
            title: offer.title,
            startsAt: offer.startsAt,
          });
          if (match.outcome === 'paired' && !hiddenDrafts.has(match.action.actionId)) {
            hiddenDrafts.add(match.action.actionId);
            approvesByOffer.set(offer.id, match.action.actionId);
          }
          if (match.outcome === 'ambiguous') {
            console.info(
              { offerId: offer.id, actionIds: match.actionIds, outcome: match.outcome },
              'open questions: a calendar offer matches more than one approved add, so it approves neither',
            );
          }
          const unapprovedIds = unapprovedCalendarAddIds(
            privateApprovals.map((action) => ({
              id: action.actionId,
              actionType: action.actionType,
              reviewerApproved: action.reviewerApproved,
              occasion: action.occasion ?? null,
            })),
            { title: offer.title, startsAt: offer.startsAt },
          );
          if (unapprovedIds.length > 0) {
            for (const id of unapprovedIds) hiddenDrafts.add(id);
            declinesByOffer.set(offer.id, unapprovedIds);
          }
        }
      }
      const questions: OpenQuestion[] = namedApprovals(
        // A household-group add is the group's question: never listed on a private
        // thread, so a private YES/NO cannot approve or decline it (VIL-525).
        (input.surface === 'group' ? approvals : privateApprovals).filter(
          (action) => !hiddenDrafts.has(action.actionId),
        ),
      ).slice(0, MAX_LISTED_APPROVALS);

      if (optIn) {
        questions.push({
          id: introOptInQuestionId(input.familyId),
          kind: 'intro_optin',
          description: 'Whether to be introduced to other Hale families nearby',
          subject: SUBJECT.intro_optin,
          answerable: KIND_ANSWERABLE.intro_optin,
          askedAt: optIn.askedAt,
          solicited: SOLICITED.intro_optin,
        });
      }
      if (proposal) {
        questions.push({
          id: proposal.id,
          kind: 'intro_proposal',
          // Not one fact about the other household — the same rule the card itself keeps.
          description: 'Whether to meet one nearby Hale family',
          subject: SUBJECT.intro_proposal,
          answerable: KIND_ANSWERABLE.intro_proposal,
          askedAt: proposal.askedAt,
          solicited: SOLICITED.intro_proposal,
        });
      }
      if (offer) {
        // The commitment's own `summary`, which the ledger's contract already requires to
        // be one short parent-safe sentence with no child detail.
        questions.push({
          id: offer.id,
          kind: 'plan_offer',
          description: offer.summary,
          subject: SUBJECT.plan_offer,
          answerable: KIND_ANSWERABLE.plan_offer,
          askedAt: offer.askedAt,
          solicited: SOLICITED.plan_offer,
        });
      }
      if (checkup) {
        // The same contract, from the same ledger: one short parent-safe sentence built
        // from the reviewed checkpoint's own task (lib/health/offer.ts).
        questions.push({
          id: checkup.id,
          kind: 'checkup_offer',
          description: checkup.summary,
          subject: SUBJECT.checkup_offer,
          answerable: KIND_ANSWERABLE.checkup_offer,
          askedAt: checkup.askedAt,
          solicited: SOLICITED.checkup_offer,
        });
      }
      if (welcome) {
        // The commitment's own `summary` once more. It names a poster and no household,
        // which is exactly what the ping already said to this same reader (rule #1).
        questions.push({
          id: welcome.id,
          kind: 'founder_welcome_offer',
          description: welcome.summary,
          subject: SUBJECT.founder_welcome_offer,
          answerable: KIND_ANSWERABLE.founder_welcome_offer,
          askedAt: welcome.askedAt,
          solicited: SOLICITED.founder_welcome_offer,
        });
      }
      if (readiness) {
        // The source's own one-line summary: Hale's words from its own ask, naming the
        // portal and nothing about the child (rule #1).
        questions.push({
          id: readiness.id,
          kind: 'registration_readiness',
          description: readiness.summary,
          subject: SUBJECT.registration_readiness,
          answerable: KIND_ANSWERABLE.registration_readiness,
          askedAt: readiness.askedAt,
          solicited: SOLICITED.registration_readiness,
        });
      }
      if (assent) {
        // NOT the invite's display name and not the number: the parent typed both about
        // somebody who has not answered, and this description goes to a model (rule #1).
        questions.push({
          id: assent.id,
          kind: 'co_parent_assent',
          description: 'Whether to text the number you gave me and seat them as your co-parent',
          subject: SUBJECT.co_parent_assent,
          answerable: KIND_ANSWERABLE.co_parent_assent,
          askedAt: assent.askedAt,
          solicited: SOLICITED.co_parent_assent,
        });
      }
      // OLDEST FIRST — the order the texts reached the phone — because a position printed
      // against two notices about the same occasion has to mean what a parent means by
      // "the first one". One whose send time is not known went before the clock existed.
      const orderedOffers = [...emailOffers].sort((a, b) =>
        a.askedAt === null || b.askedAt === null
          ? Number(b.askedAt === null) - Number(a.askedAt === null)
          : a.askedAt.getTime() - b.askedAt.getTime(),
      );
      const offerPositions = duplicatePositions(orderedOffers.map((offer) => offer.subject));
      for (const [index, emailOffer] of orderedOffers.entries()) {
        // The offer row's own one-line summary: the title Hale already texted this parent
        // and nothing else — never the subject line, never the snippet (rule #1).
        const approvesActionId = approvesByOffer.get(emailOffer.id);
        const declinesActionIds = declinesByOffer.get(emailOffer.id);
        questions.push({
          id: emailOffer.id,
          kind: 'email_alert_add',
          description: emailOffer.summary,
          // The offer's OWN phrase, so two standing alerts can be told apart at all — and
          // its position when even the titles are the same.
          subject: `${emailOffer.subject}${offerPositions[index]}`,
          answerable: KIND_ANSWERABLE.email_alert_add,
          askedAt: emailOffer.askedAt,
          solicited: SOLICITED.email_alert_add,
          ...(approvesActionId ? { approvesActionId } : {}),
          ...(declinesActionIds && declinesActionIds.length > 0
            ? { declinesActionId: declinesActionIds[0], declinesActionIds }
            : {}),
          ...(emailOffer.readFromPage ? { readFromPage: true } : {}),
        });
      }
      if (evening) {
        // Hale's own words about its own ask, with no child name in them — the names are
        // in the text the parent is holding, and this line goes to a model (rule #1).
        questions.push({
          id: evening.id,
          kind: 'evening_check_in',
          description: 'How the day went at home',
          subject: SUBJECT.evening_check_in,
          answerable: KIND_ANSWERABLE.evening_check_in,
          askedAt: evening.askedAt,
          solicited: SOLICITED.evening_check_in,
        });
      }
      if (activityAsk) {
        // Hale's own words about its own ask, with no child name and no activity title
        // in them — the title is in the text the parent is holding, and this line goes
        // to a model (rule #1).
        questions.push({
          id: activityAsk.id,
          kind: 'activity_followup_ask',
          description: 'How an activity went',
          subject: SUBJECT.activity_followup_ask,
          answerable: KIND_ANSWERABLE.activity_followup_ask,
          askedAt: activityAsk.askedAt,
          solicited: SOLICITED.activity_followup_ask,
        });
      }
      if (weekdayCare) {
        // Hale's own words about its own ask, with no child name in them — the name is
        // in the text the parent is holding, and this line goes to a model (rule #1).
        questions.push({
          id: weekdayCare.id,
          kind: 'weekday_care',
          description:
            weekdayCare.scope === 'break_dates'
              ? "When this household's winter break starts and ends"
              : 'How this household covers its weekdays',
          subject: SUBJECT.weekday_care,
          answerable: KIND_ANSWERABLE.weekday_care,
          askedAt: weekdayCare.askedAt,
          solicited: SOLICITED.weekday_care,
        });
      }
      if (emptySaturday) {
        questions.push({
          id: emptySaturday.id,
          kind: 'empty_saturday',
          description: 'Whether to hear one nearby Saturday find',
          subject: SUBJECT.empty_saturday,
          answerable: KIND_ANSWERABLE.empty_saturday,
          askedAt: emptySaturday.askedAt,
          solicited: SOLICITED.empty_saturday,
        });
      }
      if (daycareFollowup) {
        // Hale's own words about its own ask, with neither the provider nor the child
        // in them — both are in the text the parent is holding (rule #1).
        questions.push({
          id: daycareFollowup.id,
          kind: 'daycare_followup',
          description: 'How the daycare they told me about is going',
          subject: SUBJECT.daycare_followup,
          answerable: KIND_ANSWERABLE.daycare_followup,
          askedAt: daycareFollowup.askedAt,
          solicited: SOLICITED.daycare_followup,
        });
      }
      if (revokeConfirm) {
        questions.push({
          id: revokeConfirm.id,
          kind: 'forward_address_revoke',
          // NOT the address and NOT the token: this line goes to a model, and the whole
          // reason the address is a credential is that it is a secret (rule #1,
          // forward-address.ts). Hale's own question, minus the thing it is about.
          description: 'Whether to turn off your forwarding address',
          subject: SUBJECT.forward_address_revoke,
          answerable: KIND_ANSWERABLE.forward_address_revoke,
          askedAt: revokeConfirm.askedAt,
          solicited: SOLICITED.forward_address_revoke,
        });
      }
      if (promise) {
        // The commitment's own `summary` again — one short parent-safe sentence, the
        // ledger's contract for every row on it.
        questions.push({
          id: promise.id,
          kind: 'activity_followup',
          description: promise.summary,
          subject: SUBJECT.activity_followup,
          answerable: KIND_ANSWERABLE.activity_followup,
          askedAt: promise.askedAt,
          solicited: SOLICITED.activity_followup,
        });
      }
      return questions;
    },
  };
}

/**
 * The drafted actions, each named by something a parent could actually pick out.
 *
 * THE TYPE LABEL AND NEVER THE PAYLOAD. A drafted action can be a teenager's, and
 * `actionTypeLabel` is derived from the type alone (rule #1, format/labels.ts).
 *
 * WHICH IS WHY DUPLICATES HAPPEN. Two calendar additions are two different changes with
 * one label, and "Which one - add to your calendar, or add to your calendar?" is not a
 * question. The numbered menu this replaced did not have that problem, and dropping the
 * menu without replacing what it did would have moved a dead end rather than removed one.
 * So a label that repeats gets its POSITION in the same oldest-first list the ordinal
 * grammar resolves against — as a description ("the first"), not as an instruction
 * ("YES 1"). A parent says "the first one" and it resolves; "yes 1" also still resolves,
 * because no read was removed.
 *
 * A label that does not repeat is left completely alone, which is the common case.
 *
 * A DRAFT THAT HAS NOT CLEARED THE REVIEWER IS STILL A QUESTION, and it is still listed —
 * the parent can say "drop that one" and `declineDraftedAction` will do it. What it is
 * not is ACCEPTABLE: `approveDraftedAction` refuses any draft whose verdict is not
 * `approved` (rule #3), so its yes is marked closed here and the resolver will not bind an
 * acceptance to it (2026-08-20: it did, and the parent was answered with a sentence about
 * Hale's own review instead).
 */
function namedApprovals(approvals: ReadonlyArray<PendingAction>): OpenQuestion[] {
  // Names EVERY pending action and lets each caller take what it can show. The two
  // callers cut the list at the same ceiling but they cut it at different moments (one
  // before sending it to a model, one while writing a sentence with an overflow count),
  // and slicing here would silently zero that count.
  const labels = approvals.map((action) => actionTypeLabel(action.actionType));
  const positions = duplicatePositions(labels);
  return approvals.map((action, index) => {
    const label = labels[index] as string;
    const position = positions[index] as string;
    return {
      id: action.actionId,
      kind: 'approval' as const,
      description: `${label}${position}`,
      subject: `${label.toLowerCase()}${position}`,
      answerable: { yes: action.reviewerApproved, no: true },
      // Drafted-at is not threaded through PendingAction; null keeps the recency
      // precedence OFF whenever a draft is pending, which is the safe side (a bare YES
      // near an open approval is the expensive coin flip).
      askedAt: null,
      solicited: SOLICITED.approval,
    };
  });
}

/** Only as many as a list can hold — {@link MAX_LISTED_APPROVALS} is 3. */
const ORDINAL_WORD = ['first', 'second', 'third'];

/**
 * ` (the first)` for every phrase that REPEATS in this list, and '' for the rest.
 *
 * TWO KINDS NEED IT and the rule has to be one rule: a family can hold three drafted
 * changes and three email-alert offers, and either pair can arrive carrying one phrase —
 * two calendar adds share a type label, two notices about the same occasion share a
 * title. "Which one - X, or X?" is not a question, and a word pick cannot land on a word
 * both options say (`distinctiveWords` drops it), so a repeated phrase gets its POSITION
 * in the list as a description a parent can answer — never as an instruction.
 *
 * The caller owns the ORDER, because the position only means something if the list is in
 * the order the parent met them: oldest first, for both callers.
 */
function duplicatePositions(phrases: readonly string[]): string[] {
  return phrases.map((phrase, index) =>
    phrases.filter((other) => other === phrase).length > 1
      ? ` (the ${ORDINAL_WORD[index] ?? `${index + 1}`})`
      : '',
  );
}

/**
 * The same names, for the clarifying sentence the APPROVAL grammar sends when a bare
 * "yes" arrives with several drafts pending.
 *
 * One namer, two callers, deliberately: the question Hale prints and the question the
 * resolver is shown have to be the same question, or a parent answers "the second one"
 * about a list that was numbered differently behind the scenes.
 */
export function approvalSubjects(pending: ReadonlyArray<PendingAction>): string[] {
  return namedApprovals(pending).map((question) => question.subject);
}

/** The opt-in question is an ABSENCE — a delivered ask with no consent row behind it — so
 * it has no row id of its own and gets a derived one. Exported because the applier reads
 * it back to know which question was answered. */
export function introOptInQuestionId(familyId: string): string {
  return `intro_optin:${familyId}`;
}
