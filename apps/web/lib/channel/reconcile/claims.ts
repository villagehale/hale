import { endsInAbbreviation } from './sentences';

/**
 * VIL-293 · THE RECONCILIATION PRIMITIVE, half one — what did this message CLAIM?
 *
 * THE INVARIANT: a sentence that asserts Hale has a row must be reconcilable against
 * that row before it reaches a transport. The other half (reconcile.ts) does the
 * reconciling; this half decides what there is to reconcile, and it does it with
 * regexes and nothing else.
 *
 * DETERMINISTIC ON EVERY PATH, and that is a requirement rather than a preference. The
 * inline coach lane runs this on the string the model just wrote, in front of a parent
 * holding a phone: a model call here would double the turn's latency and would make the
 * gate that catches a hallucinated promise itself capable of hallucinating. So it is
 * text in, spans out, no client, no await.
 *
 * FIVE CLAIM FAMILIES, and the taxonomy is closed on purpose (see {@link ClaimKind}).
 * "I'll let you know once it's done" is not in it, and that is not an oversight: every
 * family here names a question the database can answer, plus the one family whose answer
 * is always no. A wider net would refuse the deterministic templates that have said
 * "I'll text you when something needs doing" since launch — sentences that are true
 * because the machine underneath them is true, with no row to point at.
 *
 * WHAT IT COST TO NOT HAVE THIS (the 2026-08-21/22 audit):
 *   · "I'm watching that morning and I'll text you before it goes live" — nothing was
 *     watching. The registration ladder is a sweep; a coach turn cannot arm it, and no
 *     row existed to say the parent had been told otherwise.
 *   · "I'm checking details on 5 finds nearby - I'll text you the good ones" — the
 *     promise tool was never called, so the 24h sweep could not select the family.
 *   · "I'll cut the one sec messages and just answer" — a promise about Hale's own
 *     wiring, which no ledger can hold and no code path can keep.
 *   · "your well-baby visit is booked" — with nothing on the family's calendar.
 */

/**
 * The five things a message can claim that this primitive knows how to check.
 *
 * Each maps to exactly one question in reconcile.ts, and three of the five can be
 * answered yes. `self_referential` never can — a promise about how Hale behaves has no
 * table. `co_parent_invite` never can either: the invite path sends, then says so, and
 * a model sentence is not that path.
 */
export type ClaimKind =
  /** "I'm watching that morning and I'll text you before it goes live." */
  | 'registration_watch'
  /** "I'll check the details and text you the good ones." */
  | 'activity_followup'
  /** "Your well-baby visit is booked." — an assertion that a placement exists. */
  | 'scheduled_event'
  /** "I'll cut the one sec messages and just answer." — a promise about Hale itself. */
  | 'self_referential'
  /**
   * "I'll send an invite to that number." The 2026-09-24 Linq turn: the model said
   * the invite left, and the number was never texted.
   */
  | 'co_parent_invite';

export interface StateClaim {
  /**
   * The sentence exactly as it appears in the body. It is the SPAN, not a paraphrase,
   * because a lane that cannot re-ask has one honest move left: drop the sentence and
   * send what survives. That only works if the string can be found again.
   */
  sentence: string;
  kind: ClaimKind;
  /**
   * The claim's content words, lowercased — what a `scheduled_event` is matched on.
   * Empty for the promise families, which are matched by KIND against the ledger and
   * never by their words.
   */
  words: readonly string[];
}

/**
 * Sentence-ish. SMS bodies are two segments of plain ASCII, so terminal punctuation and
 * newlines are the whole grammar; a dash-joined clause stays with its sentence because
 * "I'm watching that morning and I'll text you before it goes live" is one claim.
 *
 * A CAPITAL LETTER IS REQUIRED after the break, and that is not tidiness. Every
 * registration leg Hale sends contains "7:00 a.m.", and a naive split on `.` shatters it
 * into fragments — which loses the claim (neither half holds both the verb and the
 * subject) AND loses the span a lane needs to drop a sentence it cannot back.
 */
const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z(])|\n+/g;

/**
 * VIL-575 · a sentence is the span a lane cuts; its pieces are what gets judged. A break
 * after "St." or "Sat." is joined so a cut never ends at the abbreviation, but the join
 * is only sometimes right: "booked for Sat. Want me to add swim?" is two sentences, and
 * judging the joined text would let the trailing "?" (or a negation in either half)
 * exempt the booking claim before it.
 */
interface JoinedSentence {
  sentence: string;
  pieces: string[];
}

function sentencesOf(body: string): JoinedSentence[] {
  const sentences: JoinedSentence[] = [];
  let pieces: string[] = [];
  let from = 0;
  let pieceFrom = 0;
  const close = (end: number) => {
    pieces.push(body.slice(pieceFrom, end));
    const sentence = body.slice(from, end).trim();
    if (sentence.length > 0) {
      sentences.push({ sentence, pieces: pieces.map((piece) => piece.trim()) });
    }
    pieces = [];
  };
  for (const boundary of body.matchAll(SENTENCE_BREAK)) {
    const next = boundary.index + boundary[0].length;
    // "St. Mary's" is one sentence; a line break always ends one.
    if (!boundary[0].includes('\n') && endsInAbbreviation(body.slice(from, boundary.index))) {
      pieces.push(body.slice(pieceFrom, boundary.index));
    } else {
      close(boundary.index);
      from = next;
    }
    pieceFrom = next;
  }
  close(body.length);
  return sentences;
}

/** Hale is about to do something: "I'll text you", "I will send", "I'm going to check". */
const FIRST_PERSON_FUTURE = /\bi(?:'ll|\s+will|'m\s+going\s+to|\s+am\s+going\s+to)\b/i;
/** Hale says it is doing something RIGHT NOW: "I'm watching", "I'm checking". A claim
 * about live state, and the harder half of the 2026-08-21 pair — a sweep that is not
 * running is not made to run by the present tense. */
const FIRST_PERSON_PROGRESSIVE = /\bi'm\s+\w+ing\b/i;

/** The sentence disowns the promise it contains. Checked before anything else, because
 * "I can't watch a site and ping you" is the TRUE version of the claim above it. */
const FIRST_PERSON_NEGATED =
  /\bi\s*(?:'m not|am not|can'?t|cannot|won'?t|will not|don'?t|do not|couldn'?t)\b/i;

/** Somebody else's promise, reported. "You said you'll register her Monday" is the
 * parent's commitment, and Hale repeating it owes nothing. */
const REPORTED_SPEECH =
  /\b(?:you|they|she|he)\s+(?:said|told|mentioned|wrote|promised)\b|\byour\s+(?:note|text|message|last\s+text)\s+(?:said|says)\b/i;

/** The SUBJECT of the assertion is an absence: "Nothing's booked until you call the
 * clinic" is the drafted-action receipt, and it is the opposite of a booking claim. */
const NEGATIVE_SUBJECT = /\b(?:nothing|none|nobody|neither|no)\b/i;

/** Hale will TELL the parent, or is watching so it can. */
const NOTIFY_VERB =
  /\b(?:watch|watching|keep\s+an\s+eye|monitor|monitoring|text|texting|message|messaging|ping|let\s+you\s+know|flag|alert|remind|tell\s+you|send)\b/i;
/** The registration morning, named as ITSELF. Deliberately NOT "window" or "spot": the
 * ladder's own check-in reply says "I'll flag the next Halton Hills window early", and
 * that sentence is about a cycle nobody has published yet.
 *
 * This is the CLAIM'S kind, not what a course page may back: reconcile.ts reads the
 * watched OBJECT ("fall registration", "the registration morning") on its own, because
 * "so you can register" on a one-class ack is a purpose, not a season (VIL-337). */
const REGISTRATION_NAMED = /\b(?:registration|register|registering|sign[-\s]?ups?|signing\s+up)\b/i;
/** ...or named by what it is about to do, which is the half a class page shares. */
const REGISTRATION_OPENING = /\b(?:opens?|opening|goes?\s+live|go\s+live|doors\s+open)\b/i;

/** Hale will go and look, or come back with what it found. */
const RETURN_VERB =
  /\b(?:come\s+back|circle\s+back|get\s+back|follow\s+up|check|checking|look|looking|find|finding|dig|digging|text|texting|message|send|let\s+you\s+know)\b/i;
/** Something to look FOR. "schedule" is absent on purpose — the caregiver welcome says
 * "I'll text you the week's schedule", and that is the weekly loop, not a search.
 *
 * THE SECOND GROUP IS WHAT HALE COMPOSES rather than what Hale finds, and it was missing
 * until VIL-313. This list was written off an SMS corpus, where a coming-back promise is
 * always about a FIND; a CALL produced the other half of the shape on its first real
 * outing — "Once I've got the details locked down I'll text you" and "I'll send you the
 * Three-Day Potty breakdown after this call" (founder call CA170c1fb0, 03:11-03:14Z).
 * Both are Hale promising to send a thing it will put together, both went unmatched,
 * both left no row, and no text followed either.
 *
 * Nothing shipped says these words. Checked against every deterministic template on the
 * wire — the caregiver welcome's "the week's schedule", the intros' "at the next good
 * match", the ladder's "your plan the evening before" — and none of them
 * names a deliverable. "guide" and "plan" are deliberately absent: "guidance" is what
 * the tool-ack line says out loud, and "plan" is the registration ladder's own promise,
 * which is a different ledger kind. */
const ACTIVITY_SUBJECT =
  /\b(?:finds?|options?|class(?:es)?|programs?|activit(?:y|ies)|camps?|swim\w*|gym\w*|lessons?|listings?|sessions?|nearby|good\s+ones|keep\s+looking|keep\s+digging|keep\s+searching|details|breakdown|rundown|write[-\s]?up|walkthrough|checklist)\b/i;

/** Hale promises to change how Hale behaves. */
const CEASE_VERB =
  /\b(?:cut|stop|skip|drop|quit|avoid|no\s+longer|knock\s+off|hold\s+off\s+on|stop\s+sending)\b/i;
/** ...about its own output, which is the only thing that makes it self-referential
 * rather than a promise about the family's week. */
const OWN_OUTPUT =
  /\b(?:messages?|texts?|texting|replies|reply|replying|one\s+sec|updates?|notifications?|pings?|check[-\s]?ins?|nudges?)\b/i;

/** An assertion that a placement EXISTS. */
const SCHEDULED_ASSERTION =
  /\b(?:is|are|'s|'re)\s+(?:booked|scheduled|confirmed|on\s+your\s+calendar|in\s+your\s+calendar)\b|\bi'?(?:ve|\s+have)\s+(?:booked|added|scheduled|put)\b|\byou'?re\s+(?:booked|registered|signed\s+up|all\s+set)\b/i;

/** Words that carry no subject — dropped before a `scheduled_event` is matched against
 * what is actually on the family's calendar. */
const EMPTY_WORDS = new Set([
  'your',
  'their',
  'this',
  'that',
  'with',
  'from',
  'have',
  'been',
  'there',
  'here',
  'they',
  'them',
  'into',
  'just',
  'still',
  'next',
  'last',
  'week',
  'weeks',
  'today',
  'tomorrow',
  'booked',
  'scheduled',
  'confirmed',
  'calendar',
  'added',
  'already',
  'going',
  'about',
  'what',
  'when',
  'over',
  'well',
  'good',
  'ones',
]);

function contentWords(sentence: string): string[] {
  return [
    ...new Set(
      sentence
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((word) => word.length >= 4 && !EMPTY_WORDS.has(word)),
    ),
  ];
}

/** Everything inside double quotes is somebody else's sentence. Removed before the
 * first-person patterns run, so `Your note said "I'll sign her up Monday"` reads as the
 * report it is. Single quotes are left alone — `I'll` contains one. */
function withoutQuotedSpans(sentence: string): string {
  return sentence.replace(/["“”][^"“”]*["“”]/g, ' ');
}

/** Hale says it has invited someone, or that it is about to. Negation is already out. */
function isCoParentInviteClaim(text: string): boolean {
  const future = /\bi(?:['’]ll|\s+will|['’]m\s+going\s+to|\s+am\s+going\s+to)\b/i;
  const already = /\bi(?:['’]ve|\s+have)\s+(?:sent|texted)\b/i;
  if (!future.test(text) && !already.test(text)) return false;
  // "I'll invite them" and "I'll send an invite" and "I'll send an invitation".
  return /\b(?:invite|invitation)\b/i.test(text);
}

/**
 * The body says the registration date is not in hand. A later-text promise in that
 * body is a registration watch: `promise_activity_followup` writes no
 * `registration_sequences` row, so it cannot make "I'll text you" true.
 */
function registrationDateUnpublished(body: string): boolean {
  const missing =
    /\b(?:don['’]?t have|do not have|still looking|ran out of time|didn['’]?t list|did not list|no opening|haven['’]?t found|have not found|isn['’]?t posted|is not posted)\b/i.test(
      body,
    );
  if (!missing) return false;
  if (/\bregistration\b/i.test(body)) return true;
  return /\b(?:can['’]?t|cannot)\s+promise\b/i.test(body) && /\b(?:reminder|morning)\b/i.test(body);
}

function kindOf(sentence: string, dateUnpublished: boolean): ClaimKind | null {
  // A question is a proposal, not a claim. "Want me to watch that morning?" asks for
  // permission Hale does not yet have, and refusing it would refuse the honest move.
  if (sentence.trimEnd().endsWith('?')) return null;

  const text = withoutQuotedSpans(sentence);
  if (REPORTED_SPEECH.test(text)) return null;
  if (FIRST_PERSON_NEGATED.test(text)) return null;
  // Before the other first-person families. "I'll send an invite" also contains a
  // notify verb, and classifying it as a watch or a follow-up would let a ledger
  // row about something else back a text to a stranger.
  if (isCoParentInviteClaim(text)) return 'co_parent_invite';

  const speaks = FIRST_PERSON_FUTURE.test(text) || FIRST_PERSON_PROGRESSIVE.test(text);
  if (speaks) {
    if (CEASE_VERB.test(text) && OWN_OUTPUT.test(text)) return 'self_referential';
    // Before the activity follow-up. "I'll text you what I find" is that follow-up
    // when Hale is still searching classes. When this body already says the
    // registration date is not in hand, the same words promise a text no activity
    // row will send.
    if (dateUnpublished && FIRST_PERSON_FUTURE.test(text) && NOTIFY_VERB.test(text)) {
      return 'registration_watch';
    }
    if (
      NOTIFY_VERB.test(text) &&
      (REGISTRATION_NAMED.test(text) || REGISTRATION_OPENING.test(text))
    ) {
      return 'registration_watch';
    }
    if (RETURN_VERB.test(text) && ACTIVITY_SUBJECT.test(text)) return 'activity_followup';
  }
  const assertion = SCHEDULED_ASSERTION.exec(text);
  if (assertion && !NEGATIVE_SUBJECT.test(text.slice(0, assertion.index + 2))) {
    return 'scheduled_event';
  }
  return null;
}

/**
 * Every claim this body makes, in the order it makes them.
 *
 * An empty array is the ordinary answer and means exactly what it says: nothing in here
 * asserts a row. It does NOT mean the message is true — only that nothing in it is this
 * primitive's to check.
 */
export function extractStateClaims(body: string): StateClaim[] {
  const dateUnpublished = registrationDateUnpublished(body);
  const claims: StateClaim[] = [];
  for (const { sentence, pieces } of sentencesOf(body)) {
    // Each piece is judged as if it stood alone, and the joined text too, for a claim
    // that spans the abbreviation ("when St. Mary's registration opens"). One claim per
    // kind, all spanning the joined sentence, so no piece's claim hides behind another's.
    const judged = pieces.length > 1 ? [...pieces, sentence] : [sentence];
    const seen = new Set<ClaimKind>();
    for (const text of judged) {
      const kind = kindOf(text, dateUnpublished);
      if (kind === null || seen.has(kind)) continue;
      seen.add(kind);
      claims.push({
        sentence,
        kind,
        words: kind === 'scheduled_event' ? contentWords(text) : [],
      });
    }
  }
  return claims;
}

/**
 * The claims that are false whatever the database says — the half of the primitive that
 * needs no query and therefore runs at the seams that have no database handle.
 *
 * ONE READER with the full reconcile (reconcile.ts routes the same kind to the same
 * refusal), so a choke point and a coach turn cannot disagree about whether a sentence
 * is sendable.
 */
export function claimsNoLedgerCanBack(body: string): StateClaim[] {
  // `co_parent_invite` is in this set on purpose. The SMS invite path says it
  // sent only after the SMS door accepts, and that ack does not match this claim.
  // A model sentence ("I'll send an invite", "I'll invite them") has no row
  // that makes it true, on Linq or anywhere else. The dispatch choke has no
  // database, so this is the gate that keeps the sentence off every template.
  return extractStateClaims(body).filter(
    (claim) => claim.kind === 'self_referential' || claim.kind === 'co_parent_invite',
  );
}
