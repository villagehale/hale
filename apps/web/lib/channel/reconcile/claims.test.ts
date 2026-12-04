import { describe, expect, it } from 'vitest';
import { coParentInviteSentAck } from '~/lib/channel/coparent/copy';
import { claimsNoLedgerCanBack, extractStateClaims } from './claims';

/**
 * The corpus is the 2026-08-21/22 audit, verbatim, plus the deterministic templates that
 * have been on the wire since launch. Both halves are load-bearing: an extractor that
 * only catches the audit is one that refuses START_ACK on Monday.
 */

const kinds = (body: string, context?: Parameters<typeof extractStateClaims>[1]) =>
  extractStateClaims(body, context).map((claim) => claim.kind);

describe('extractStateClaims — the audit sentences', () => {
  it('reads the Aug 21 registration watch as a registration_watch claim', () => {
    expect(kinds("I'm watching that morning and I'll text you before it goes live.")).toEqual([
      'registration_watch',
    ]);
  });

  it('reads the Aug 12 activity promise as an activity_followup claim', () => {
    expect(kinds("I'm checking details on 5 finds nearby - I'll text you the good ones.")).toEqual([
      'activity_followup',
    ]);
  });

  it('reads the Aug 12 behaviour promise as self-referential', () => {
    expect(kinds("I'll cut the one sec messages and just answer.")).toEqual(['self_referential']);
  });

  it('reads a booking assertion as a scheduled_event claim', () => {
    expect(kinds('Your well-baby visit is booked.')).toEqual(['scheduled_event']);
  });

  it('carries the sentence span so a lane that cannot re-ask can drop it', () => {
    const body = "Swim runs Tuesdays at 4. I'll cut the one sec messages and just answer.";
    const [claim] = extractStateClaims(body);
    expect(claim?.sentence).toBe("I'll cut the one sec messages and just answer.");
    expect(body.replace(claim?.sentence ?? '', '').trim()).toBe('Swim runs Tuesdays at 4.');
  });

  it('reads several claims out of one body, in order', () => {
    expect(
      kinds(
        "I'm watching that morning and I'll text you before it goes live. Your well-baby visit is booked.",
      ),
    ).toEqual(['registration_watch', 'scheduled_event']);
  });

  it('reads the 2026-08-20 come-back promise when it names what it is coming back about', () => {
    expect(kinds("I'll keep looking and come back to you on fall swim lessons.")).toEqual([
      'activity_followup',
    ]);
  });

  it('reads I have added as a scheduled_event claim', () => {
    expect(kinds("I've added the dentist appointment for Thursday.")).toEqual(['scheduled_event']);
  });

  /**
   * VIL-313 · the two sentences Hale SPOKE on founder call CA170c1fb0 (2026-08-26,
   * 03:11-03:14Z). Both are "I will send you a thing", and neither matched: the promise
   * families were written from an SMS corpus where what Hale comes back with is a FIND,
   * so the subject list held finds, classes and camps and nothing for the thing Hale
   * composes itself. Zero rows were written for either, and no text ever followed.
   */
  it('reads the spoken "once I have the details I will text you" as an activity_followup claim', () => {
    expect(kinds("Once I've got the details locked down I'll text you.")).toEqual([
      'activity_followup',
    ]);
  });

  it('reads the spoken "I will send you the breakdown" as an activity_followup claim', () => {
    expect(kinds("I'll send you the Three-Day Potty breakdown after this call.")).toEqual([
      'activity_followup',
    ]);
  });

  it('keeps a find-promise as an activity follow-up when the date is not what is missing', () => {
    expect(kinds("I'll text you what I find.")).toEqual(['activity_followup']);
  });
});

describe('extractStateClaims — a registration date the turn was not handed', () => {
  const NO_DATE = { registrationDateHanded: false } as const;
  const bodies = [
    "I don't have a registration date for the Town of Milton's learn to skate yet, and I'm still looking. I'll text you what I find.",
    "I don't have the winter 2027 registration dates for Milton residents or non-residents yet. What I found on the Town's pages didn't list them, and the live search ran out of time. I'll keep digging and text you both dates once I have them.",
    "I can't promise a reminder for a morning that isn't posted. I'll text you what I find by tomorrow.",
  ];

  it.each(bodies)('reads the later text as a registration watch: %s', (body) => {
    expect(kinds(body, NO_DATE)).toEqual(['registration_watch']);
  });

  it('leaves the same find promise as an activity follow-up when the turn was handed a date', () => {
    expect(kinds(bodies[0] ?? '')).toEqual(['activity_followup']);
    expect(kinds(bodies[0] ?? '', { registrationDateHanded: true })).toEqual(['activity_followup']);
  });
});

describe('extractStateClaims — the false positives that would break production', () => {
  it('leaves a second-person prediction alone', () => {
    expect(kinds("You'll want to register soon - Halton Hills opens Sep 1.")).toEqual([]);
  });

  it('leaves a quoted parent promise alone', () => {
    expect(kinds('Your note said "I\'ll sign her up Monday" so I have not touched it.')).toEqual(
      [],
    );
  });

  it('leaves a reported parent promise alone even unquoted', () => {
    expect(kinds("You said you'll register her Monday.")).toEqual([]);
  });

  it('leaves a refusal alone — the true version of the same claim', () => {
    expect(kinds("I can't watch a site and ping you when registration opens.")).toEqual([]);
  });

  it('leaves an offer-shaped question alone', () => {
    expect(kinds('Want me to watch that morning and text you before it opens?')).toEqual([]);
  });

  it('leaves an absence assertion alone', () => {
    expect(
      kinds('Drafted onto your week. The clinic call is still yours. Want me to keep it?'),
    ).toEqual([]);
  });

  it.each([
    ["You're back - I'll text you when something needs doing.", 'START_ACK'],
    [
      "You're in - I'll text you the evening before and about an hour before anything you help with, and nothing else.",
      'caregiver accepted',
    ],
    ["I've already texted them - I'll let you know as soon as they answer.", 'caregiver pending'],
    ["Approved - book a checkup. I'll let you know once it's done.", 'approval receipt'],
    ["Thanks - I'll use that from now on.", 'name captured'],
    [
      "I'm still double-checking that one myself - nothing for you to do yet, I'll come back to you on it.",
      'not_reviewer_approved',
    ],
    ["Sorry - that one filled. Noted, and I'll flag the next Halton Hills window early.", 'missed'],
    [
      "Halton Hills Fall 2026 recreation registration opens Sep 1, 7:00 a.m. for Noah. I'll send your plan the evening before.",
      'heads_up leg',
    ],
    [
      'Tomorrow: Halton Hills Fall 2026 opens 7:00 a.m. for Noah. Sign in tonight and have this open: https://x.test/a',
      'battle_plan leg',
    ],
    ['Halton Hills Fall 2026 opens 7:00 a.m. Your link: https://x.test/a', 'go leg'],
    [
      "Reply with your kids' names, ages, and postal code and I'll text back what's coming.",
      'cold start',
    ],
    [
      "I'm still learning what's on around you - I'll have a pick for you soon.",
      'radar still learning',
    ],
    [
      "I'm mapping what's near you now - nothing to point you to yet, and no registration date coming up.",
      'radar mapping',
    ],
    ['All on your calendar.', 'weekly plan placed'],
  ])('%s (%s) is not a claim this primitive owns, or is one a live row backs', (body) => {
    // The two that ARE claims here are the ladder's own legs, and they are backed by the
    // live sequence — reconcile.ts asserts that. What must never happen is a THIRD kind
    // appearing, or a self-referential refusal on a shipped template.
    expect(claimsNoLedgerCanBack(body)).toEqual([]);
  });

  it('keeps "7:00 a.m." inside its sentence rather than shattering the leg', () => {
    // The abbreviation is why the split needs a capital after it. Shattered, the leg's
    // first sentence loses "for Noah" and the span a drop-the-sentence lane would cut is
    // wrong. Neither half claims a watch: the ladder promises a PLAN, which is its own
    // ledger kind, and it never says it is watching.
    expect(
      extractStateClaims(
        "Halton Hills Fall 2026 recreation registration opens Sep 1, 7:00 a.m. for Noah. I'll send your plan the evening before.",
      ),
    ).toEqual([]);
  });

  it('keeps "St. Mary\'s" inside its sentence, so the claim is the whole sentence (VIL-575)', () => {
    expect(
      extractStateClaims("Swim runs Tuesdays at 4. Your visit at St. Mary's clinic is booked."),
    ).toEqual([
      expect.objectContaining({
        sentence: "Your visit at St. Mary's clinic is booked.",
        kind: 'scheduled_event',
      }),
    ]);
  });

  it.each([
    ['Your visit is booked for Sat. Want me to add swim?', 'scheduled_event'],
    ['Your well-baby visit is booked for Sat. Want me to add a reminder?', 'scheduled_event'],
    ["I can't make it Mon. I'll send an invite.", 'co_parent_invite'],
    ["I'll text you when registration opens on Sat. Does that work?", 'registration_watch'],
    ["I'll text you before it opens on Sept. Sound good?", 'registration_watch'],
  ])(
    'a claim ending in an abbreviation is not hidden by the sentence it joins: %s',
    (body, kind) => {
      // The joined sentence is the span, so a cut never ends at "Sat.", but the question
      // and the negation that follow it belong to the next piece, not to the claim.
      expect(extractStateClaims(body)).toEqual([expect.objectContaining({ sentence: body, kind })]);
    },
  );

  it('reads a claim that spans the abbreviation it was joined on', () => {
    expect(extractStateClaims("I'll text you when St. Mary's registration opens.")).toEqual([
      expect.objectContaining({ kind: 'registration_watch' }),
    ]);
  });

  it("is not a claim when the joined sentence is a question about St. Mary's", () => {
    expect(extractStateClaims("Is swim at St. Mary's?")).toEqual([]);
  });

  it('reads a one-sentence watch promise the ladder legs never make', () => {
    expect(kinds("I'll text you when Halton Hills registration opens.")).toEqual([
      'registration_watch',
    ]);
  });
});

describe('claimsNoLedgerCanBack', () => {
  it('returns only the claims no row anywhere could satisfy', () => {
    const body =
      "Your well-baby visit is booked. I'll cut the one sec messages and just answer. I'm watching that morning and I'll text you before it goes live.";
    expect(claimsNoLedgerCanBack(body).map((claim) => claim.kind)).toEqual(['self_referential']);
  });

  it('is empty for an ordinary reply', () => {
    expect(claimsNoLedgerCanBack('Swim runs Tuesdays at 4 at the Gellert.')).toEqual([]);
  });

  it('treats a co-parent invite sentence as a promise no ledger can back', async () => {
    const live = "Got it, I'll send an invite to that number so they can join this thread.";
    expect(kinds(live)).toEqual(['co_parent_invite']);
    expect(claimsNoLedgerCanBack(live).map((claim) => claim.kind)).toEqual(['co_parent_invite']);
    expect(kinds("I'll invite them")).toEqual(['co_parent_invite']);
    expect(claimsNoLedgerCanBack("I'll send an invite").map((claim) => claim.kind)).toEqual([
      'co_parent_invite',
    ]);
    expect(extractStateClaims((await coParentInviteSentAck('them', 'en')) ?? '')).toEqual([]);
  });
});
