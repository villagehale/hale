import { describe, expect, it, vi } from 'vitest';
import { smsSegments } from '~/lib/channel/sms-segments';
import { loadCronSkill } from '~/lib/cron/skill';
import { linkRef } from './activity-links';
import {
  joinReplyBubbles,
  katReplyBreaks,
  pageBubbles,
  plainText,
  redactTeenNames,
  settleKatReplyBubbles,
  splitReplyBubbles,
  toSmsBubbles,
  toSmsReply,
  usesFormalChineseYou,
} from './reply';

/**
 * The post-processing between the model and the carrier. Everything asserted here is a
 * BACKSTOP: the skill already asks for plain, short, ASCII prose. These tests pin what
 * happens when it doesn't get one — which is the only case that matters, because the
 * model is the one part of this path that cannot be made to behave by construction.
 */

const TPL_PAGE = 'https://www.torontopubliclibrary.ca/programs-and-classes/';
const NOW = new Date('2026-07-30T12:00:00.000Z');
const LINK = 'https://app.villagehale.com';

/** DOBs derived from the @hale/types stage boundary (teenager ≥ 156 months), against
 * NOW rather than from any code output. */
const TEEN = { name: 'Nora', gender: 'girl', dateOfBirth: '2010-03-04' };
const TODDLER = { name: 'Milo', gender: 'boy', dateOfBirth: '2024-07-30' };

describe('redactTeenNames', () => {
  it("replaces a 13+ child's first name with the generic identifier", () => {
    const out = redactTeenNames("Nora's shift moved to Thursday.", [TEEN], NOW);

    expect(out).toBe("your kid's shift moved to Thursday.");
  });

  it('leaves a under-13 child named', () => {
    const out = redactTeenNames('Milo has swim on Tuesday.', [TODDLER], NOW);

    expect(out).toBe('Milo has swim on Tuesday.');
  });

  it('matches the name case-insensitively and only on word boundaries', () => {
    const out = redactTeenNames('nora is out. Noraville is a place.', [TEEN], NOW);

    expect(out).toBe('your kid is out. Noraville is a place.');
  });

  it('ages the gate live — a child 13 next month is still named today', () => {
    const almost = { name: 'Kit', gender: 'boy', dateOfBirth: '2013-08-30' };

    expect(redactTeenNames('Kit has practice.', [almost], NOW)).toBe('Kit has practice.');
  });

  it('redacts a name whose first or last letter is accented', () => {
    const chloe = { name: 'Chloé', gender: 'girl', dateOfBirth: '2010-03-04' };
    const emile = { name: 'Émile', gender: 'boy', dateOfBirth: '2010-03-04' };

    expect(redactTeenNames('Chloé has practice Thursday.', [chloe], NOW)).toBe(
      'your kid has practice Thursday.',
    );
    expect(redactTeenNames('Practice is with Chloé.', [chloe], NOW)).toBe(
      'Practice is with your kid.',
    );
    expect(redactTeenNames('Émile is out.', [emile], NOW)).toBe('your kid is out.');
  });

  it('still stops at the whole name when the boundary is an accented letter', () => {
    const lea = { name: 'Léa', gender: 'girl', dateOfBirth: '2010-03-04' };
    const leana = { name: 'Léana', gender: 'girl', dateOfBirth: '2021-03-04' };

    expect(redactTeenNames('Léana is with Léa on Thursday.', [lea, leana], NOW)).toBe(
      'Léana is with your kid on Thursday.',
    );
  });
});

describe('toSmsReply', () => {
  it('strips markdown the phone would render literally', () => {
    const raw = '**Two swims** this week:\n\n- Mon 4:30\n- Thu 5:15\n\nWhich one?';

    const out = toSmsReply(raw, { children: [], now: NOW });

    expect(out).toBe('Two swims this week: Mon 4:30 Thu 5:15 Which one?');
  });

  it('transliterates the characters that would flip the message to UCS-2', () => {
    const raw = 'Move swim to Tue 4:30 — it’s free then. YES to confirm.';

    const out = toSmsReply(raw, { children: [], now: NOW });

    expect(out).toBe("Move swim to Tue 4:30 - it's free then. YES to confirm.");
    expect(smsSegments(out)).toBe(1);
  });

  it('redacts a teen name before the body ever reaches the carrier', () => {
    const out = toSmsReply('Nora has practice Thursday.', {
      children: [TEEN],
      now: NOW,
    });

    expect(out).toBe('your kid has practice Thursday.');
  });

  it('leaves a reply already inside the budget untouched', () => {
    const raw = 'Move swim to Tue 4:30? YES to confirm.';

    expect(toSmsReply(raw, { children: [], now: NOW })).toBe(raw);
  });

  /**
   * VIL-434. A reply longer than two segments goes out whole. Code used to drop
   * sentences from the end until two segments remained, and it used to append an app
   * link when it did. Neither happens now.
   */
  it('sends an over-budget reply whole, and points nowhere', () => {
    const raw = [
      'Swim is on Tuesday at four thirty and Thursday at five fifteen this week.',
      'The Thursday one is at the east pool rather than the usual west pool.',
      'There is also a make-up class on Saturday morning if you would rather do that.',
      'Registration for the fall session opens on the fifteenth of next month.',
      'I can draft any of those changes for you to approve whenever you are ready.',
    ].join(' ');

    const out = toSmsReply(raw, { children: [], now: NOW });

    expect(smsSegments(raw)).toBeGreaterThan(2);
    expect(out).toBe(raw);
    expect(out).not.toContain(LINK);
    expect(out).not.toMatch(/\bthe app\b/i);
  });

  /**
   * VIL-434 live bug. "St." is not the end of a sentence. The coach sent
   * "Nothing's on Sebby's calendar today, Mon Oct 12. The Kids & Me drop-in at St."
   * because a period before a capital letter was treated as a sentence end and the
   * rest was dropped to fit two segments.
   */
  it('sends a long reply that names St. Lawrence whole, past two segments', () => {
    const raw = [
      "Nothing's on Sebby's calendar today, Mon Oct 12.",
      'The Kids & Me drop-in at St. Lawrence Community Centre runs this afternoon from 1-2:30 p.m. and their own page says it is free for under-sixes.',
      'Dr. Chen is the host this week, and the entrance is on Ave. Road beside the library.',
      'I can add it once you say you want it on the week.',
    ].join(' ');

    const out = toSmsReply(raw, { children: [], now: NOW });

    expect(smsSegments(raw)).toBeGreaterThan(2);
    expect(out).toBe(raw);
    expect(out).toContain('St. Lawrence Community Centre');
    expect(out).toContain('1-2:30 p.m. and their own page');
    expect(out).toContain('Dr. Chen');
    expect(out).toContain('Ave. Road');
    expect(out.endsWith('at St.')).toBe(false);
  });

  /**
   * VIL-434, any language. A Chinese reply and a Korean reply are UCS-2, so two segments
   * is about 140 characters. Both go out whole, past that, with every sentence ending.
   */
  it.each([
    [
      'zh',
      '今天Sebby的日历上没有安排。圣劳伦斯社区中心今天下午一点到两点半有亲子自由活动，官网说六岁以下免费。陈医生这周主持，入口在图书馆旁边的大道上。你想去的话告诉我，我帮你加到这周的日程里。另外，周六上午还有一节补课，如果周四不方便可以改到那天，秋季班的报名下个月十五号开始。',
    ],
    [
      'ko',
      '오늘 Sebby의 일정은 비어 있어요. 세인트 로렌스 커뮤니티 센터에서 오후 1시부터 2시 30분까지 부모와 아이 자유 놀이가 있고, 6세 미만은 무료라고 공식 페이지에 나와 있어요. 이번 주 진행자는 첸 선생님이고 입구는 도서관 옆이에요. 원하시면 이번 주 일정에 넣어 드릴게요.',
    ],
  ])('sends a long %s reply whole, past two segments', (_language, raw) => {
    const out = toSmsReply(raw, { children: [], now: NOW });

    expect(smsSegments(raw)).toBeGreaterThan(2);
    expect(out).toBe(raw);
    expect(out).toMatch(/[。.]$/);
  });

  it('sends a single long sentence whole', () => {
    const raw = `${'swim '.repeat(80)}now`;

    expect(toSmsReply(raw, { children: [], now: NOW })).toBe(raw);
    expect(smsSegments(raw)).toBeGreaterThan(2);
  });

  it('sends a long unbroken token whole', () => {
    const raw = 'x'.repeat(400);
    expect(toSmsReply(raw, { children: [], now: NOW })).toBe(raw);
  });

  it('refuses to emit an empty body', () => {
    expect(() => toSmsReply('   \n  ', { children: [], now: NOW })).toThrow(/empty/i);
  });
});

/**
 * VIL-434. The 2026-08-21 bench composed 548 units and the send path dropped the second
 * paragraph. Both facts now leave whole. Length stays the model's judgment in the skill.
 */
describe('an over-budget composition', () => {
  /** Verbatim from bench-calls-adv-verify.json seq 5. Do not reflow: its length IS the
   * fixture. */
  const BENCH_SEQ5 =
    'Two things worth flagging here. Fall 2026 recreation registration opens Sep 1 at ' +
    "7:00 a.m. for Halton Hills residents (Sep 8 for everyone else) - I'm already " +
    "watching it and I'll text you the week before and again just before it opens." +
    '\n\nIn the meantime, the Town of Halton Hills lists Toddler Dance for ages 2-6, ' +
    "though their site doesn't have fall dates or pricing up yet. The Acton EarlyON on " +
    'Wallace St is free for under-sixes with drop-in play most weekday mornings - their ' +
    'site says to check the Links2Care seasonal schedule for current times.';

  /** The same turn's facts, composed to the ceiling the skill now states: the verified
   * date as ONE CLAUSE, then the find. Nothing is dropped because nothing has to be. */
  const COMPOSED_TO_BUDGET =
    "Halton Hills fall registration opens Sep 1, 7:00 a.m. for residents and I'm on it - " +
    'meanwhile the Acton EarlyON on Wallace St is free drop-in for under-sixes, their ' +
    'site says to check the seasonal schedule.';

  it('sends the long bench reply whole, including both finds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const out = toSmsReply(BENCH_SEQ5, { children: [], now: NOW });

    expect(smsSegments(plainText(BENCH_SEQ5))).toBeGreaterThan(2);
    expect(out).toContain('Sep 1');
    expect(out).toContain('EarlyON');
    expect(out).toContain('Toddler Dance');
    expect(warn).not.toHaveBeenCalled();

    warn.mockRestore();
  });

  it('carries a short composition whole as well', () => {
    const out = toSmsReply(COMPOSED_TO_BUDGET, { children: [], now: NOW });

    expect(out).toBe(COMPOSED_TO_BUDGET);
    expect(out).toContain('Sep 1');
    expect(out).toContain('Acton EarlyON');
  });
});

/**
 * Skill audit P0 #3 — the siren, on the path that fires when the screen breaks.
 *
 * The off-domain screen FAILS OPEN by design (screen.ts openTheGate), so on a missing
 * key, a skill-load failure or a provider outage a "she hit her head and won't stop
 * crying" walks straight past the fixed 811/911 line and into the coach, whose skill
 * then asks it for a siren of its own — one that historically named a doctor and no
 * number at all. A prompt cannot be the guarantee here. This is.
 *
 * Strict equality against the constant, never a regex: "mentions 811" is what the
 * improvised version already did. What a parent standing over a hurt child gets has to
 * be the reviewed sentence, whole, including the 911 the improvisation drops.
 */
describe('a model-written health-line number goes out as the model wrote it', () => {
  const send = (raw: string) => toSmsReply(raw, { children: [], now: NOW });

  it.each([
    ['a referral naming only the health line', 'Sounds rough - call 811 if it gets worse.'],
    ['a referral naming only emergency', 'If she is struggling to breathe, call 911 now.'],
    ['a referral wrapped in advice', 'Most bumps are fine. Watch her, and 811 can advise.'],
    ['a referral buried in a scheduling answer', 'Swim is Tuesday. Ring 811 about the rash.'],
  ])('sends %s in the model words', (_name, raw) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(send(raw)).toBe(raw);
  });

  it('says out loud that it fired, so an improvised siren is countable', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    send('Call 811 about that one.');

    expect(logged).toHaveBeenCalledTimes(1);
  });

  /** The trigger is the two numbers as whole tokens, so an ordinary week does not trip
   * it: a clock time and a phone number both carry those digits inside something else. */
  it.each([
    'Swim moved to Thursday at 9:11 and I have told the coach.',
    'The number they gave me is 647-555-0811, want me to save it?',
  ])('leaves an ordinary reply alone: %s', (raw) => {
    expect(send(raw)).toBe(raw);
  });
});

describe('the plan offer line', () => {
  const child = { name: 'Milo', gender: 'boy', dateOfBirth: '2021-05-01' };
  // Composed by the model and already gated by offer_full_plan — the runtime only
  // protects it from the trim; it does not author it.
  const OFFER_LINE = 'Want me to send the full plan?';

  it('is appended by code, so the model never has to spend budget on it', () => {
    const reply = toSmsReply('Try a gradual fade over two weeks.', {
      children: [child],
      now: new Date('2026-08-12T12:00:00.000Z'),
      planOffer: OFFER_LINE,
    });

    expect(reply).toBe('Try a gradual fade over two weeks. Want me to send the full plan?');
  });

  it('keeps a long answer and the offer, and never cuts either', () => {
    const long = `${'A gradual fade works well here. '.repeat(9)}One last background clause.`;

    const reply = toSmsReply(long, {
      children: [child],
      now: new Date('2026-08-12T12:00:00.000Z'),
      planOffer: OFFER_LINE,
    });

    expect(reply.startsWith(long)).toBe(true);
    expect(reply.endsWith(OFFER_LINE)).toBe(true);
    expect(smsSegments(reply)).toBeGreaterThan(2);
  });

  it('does not append when the turn offered nothing', () => {
    const reply = toSmsReply('Cancel Thursday swim? YES to confirm.', {
      children: [child],
      now: new Date('2026-08-12T12:00:00.000Z'),
    });

    expect(reply).toBe('Cancel Thursday swim? YES to confirm.');
  });

  it('sends the offer once when the model wrote it too', () => {
    const reply = toSmsReply('Try a gradual fade over two weeks. Want me to send the full plan?', {
      children: [child],
      now: new Date('2026-08-12T12:00:00.000Z'),
      planOffer: OFFER_LINE,
    });

    expect(reply.match(/Want me to send the full plan\?/g)).toHaveLength(1);
  });

  it('sends the offer alone, unpadded, when the whole answer WAS the offer', () => {
    const reply = toSmsReply(OFFER_LINE, {
      children: [child],
      now: new Date('2026-08-12T12:00:00.000Z'),
      planOffer: OFFER_LINE,
    });

    expect(reply).toBe(OFFER_LINE);
  });
});

describe('the referral block', () => {
  const child = { name: 'Milo', gender: 'boy', dateOfBirth: '2021-05-01' };
  const teen = { name: 'Nora', gender: 'girl', dateOfBirth: '2010-03-04' };
  const now = new Date('2026-08-12T12:00:00.000Z');
  // What share_referral_link registered: the model's forwardable line, then the link the
  // RUNTIME assembled. The model never composed the URL.
  const BLOCK =
    "It's a text line that keeps the family week straight. https://www.villagehale.com/text?s=friend-0123456789ab";

  it('is appended after the answer, with the link last', () => {
    const reply = toSmsReply('Forward this to them - when they text me, that is their yes.', {
      children: [child],
      now,
      referral: BLOCK,
    });

    expect(reply).toBe(`Forward this to them - when they text me, that is their yes. ${BLOCK}`);
  });

  it('keeps a long answer and the link, and never cuts the URL', () => {
    const long = `${'Happy to pass this along whenever you like. '.repeat(8)}One trailing clause.`;

    const reply = toSmsReply(long, { children: [child], now, referral: BLOCK });

    expect(reply.startsWith(long)).toBe(true);
    expect(reply.endsWith('https://www.villagehale.com/text?s=friend-0123456789ab')).toBe(true);
    expect(smsSegments(reply)).toBeGreaterThan(2);
  });

  it('redacts a teen name inside the forwarded line (rule #1 — a parent sends this OUT)', () => {
    // The one piece of outbound text that leaves the family. The teen floor is
    // age-derived, so it has to cover the suffix and not just the answer.
    const reply = toSmsReply('Forward this to them.', {
      children: [teen],
      now,
      referral:
        "Nora's family uses it to keep the week straight. https://www.villagehale.com/text?s=friend-0123456789ab",
    });

    expect(reply).not.toContain('Nora');
    expect(reply).toContain('https://www.villagehale.com/text?s=friend-0123456789ab');
  });

  it('does not append when the turn shared nothing', () => {
    expect(toSmsReply('Cancel Thursday swim? YES to confirm.', { children: [child], now })).toBe(
      'Cancel Thursday swim? YES to confirm.',
    );
  });
});

/**
 * THE NEARBY COUNT — Hale-composed, never seen by the model, appended after the fit.
 *
 * Every gate here fails closed, and the reason is the one the SMS coach has no other
 * defence for: this surface has no fact lint, so a count the model could reword or move
 * is a count that can end up attached to the wrong activity.
 */
describe('the nearby count', () => {
  const now = new Date('2026-07-30T12:00:00.000Z');
  const NEARBY = {
    clause: '3 families near you say Riverdale storytime is worth it.',
    title: 'Riverdale storytime',
    otherTitles: ['Wychwood swim'],
  };

  it('appends it verbatim when the reply names that activity and no other', () => {
    const reply = toSmsReply('Riverdale storytime runs Saturdays at 10.', {
      children: [],
      now,
      nearby: NEARBY,
    });

    expect(reply).toBe(
      'Riverdale storytime runs Saturdays at 10. 3 families near you say Riverdale storytime is worth it.',
    );
  });

  it('says nothing when the reply names the OTHER offered activity', () => {
    const reply = toSmsReply('Wychwood swim runs Saturdays at 10.', {
      children: [],
      now,
      nearby: NEARBY,
    });

    expect(reply).toBe('Wychwood swim runs Saturdays at 10.');
  });

  it('says nothing when the reply names both — a count cannot say which it is about', () => {
    const reply = toSmsReply('Riverdale storytime is Saturday, Wychwood swim is Sunday.', {
      children: [],
      now,
      nearby: NEARBY,
    });

    expect(reply).not.toContain('families near you');
  });

  /**
   * One distinctive word is what the follow-up screen matches on, and it is the wrong
   * rule here: there a false hit costs a question, and here it puts a count about one
   * activity on a sentence about another.
   */
  it('says nothing when the reply brushes ONE word of the title', () => {
    const reply = toSmsReply('Storytime is usually at 10 on the weekend.', {
      children: [],
      now,
      nearby: NEARBY,
    });

    expect(reply).toBe('Storytime is usually at 10 on the weekend.');
  });

  it('says nothing when the reply names neither', () => {
    const reply = toSmsReply('I will look into it.', { children: [], now, nearby: NEARBY });

    expect(reply).toBe('I will look into it.');
  });

  it('sends a long answer and the count, both whole', () => {
    const body =
      `Riverdale storytime runs Saturdays at 10. ${'They have a craft table and a singalong too. '.repeat(5)}`.trim();

    const reply = toSmsReply(body, { children: [], now, nearby: NEARBY });

    expect(reply.startsWith(body)).toBe(true);
    expect(reply.endsWith(NEARBY.clause)).toBe(true);
    expect(smsSegments(reply)).toBeGreaterThan(2);
  });

  it('keeps the count when the only suffix is the find URL', () => {
    const reply = toSmsReply(`Riverdale story time is Saturday at 10. [${linkRef(TPL_PAGE)}]`, {
      children: [],
      now,
      nearby: {
        clause: '3 families near you say Riverdale Library is worth it.',
        title: 'Riverdale story time',
        otherTitles: [],
      },
      activityLinks: [{ ref: linkRef(TPL_PAGE), url: TPL_PAGE }],
    });

    expect(reply).toContain('3 families near you say Riverdale Library is worth it.');
    expect(reply).toContain('https://www.torontopubliclibrary.ca/programs-and-classes/');
  });

  it('still drops the count when a plan offer is the suffix', () => {
    const reply = toSmsReply(`Riverdale story time is Saturday at 10. [${linkRef(TPL_PAGE)}]`, {
      children: [],
      now,
      nearby: NEARBY,
      planOffer: 'Want me to send the full plan?',
      activityLinks: [{ ref: linkRef(TPL_PAGE), url: TPL_PAGE }],
    });

    expect(reply).not.toContain('families near you');
    expect(reply).toContain('Want me to send the full plan?');
    expect(reply).toContain('https://www.torontopubliclibrary.ca/programs-and-classes/');
  });
});

describe('plain ASCII folding', () => {
  it('folds a non-breaking hyphen and a zero-width space so a short reply stays GSM-7', () => {
    const body = `${'Up at 2 is common at eight. '.repeat(4)}One quiet check, then back to bed\u2011same as last week.\u200b`;
    const folded = plainText(body);
    expect(folded).not.toMatch(/[\u2011\u200b]/);
    expect(smsSegments(body)).toBeGreaterThan(smsSegments(folded));
  });
});

/**
 * Pages are attached by REF, never by matching words (activity-links.ts). The model
 * cites the ref a tool returned; a URL it typed never reaches the parent.
 */
describe('activity links', () => {
  const LANTERN = {
    ref: linkRef('https://tpl.example/lantern'),
    url: 'https://tpl.example/lantern',
  };
  const ROBOTICS = {
    ref: linkRef('https://tpl.example/robotics'),
    url: 'https://tpl.example/robotics',
  };
  const TUMBLERS_URL = 'https://www.haltonhills.ca/en/recreation/tiny-tumblers.aspx';
  const TUMBLERS = { ref: linkRef(TUMBLERS_URL), url: TUMBLERS_URL };
  const ANSWER =
    "Remy would be in Tiny Gym. He's 19 months, so a parent stays with him, and Mini Gym is for kids who are 3.5 and going solo.";

  it('appends the page for the ref the reply cited, and not one it did not', () => {
    const reply = toSmsReply(
      `Fanous lantern craft is on Saturday afternoon at North York. [${LANTERN.ref}]`,
      {
        children: [],
        now: NOW,
        activityLinks: [LANTERN, ROBOTICS],
      },
    );
    expect(reply).toBe(
      'Fanous lantern craft is on Saturday afternoon at North York. https://tpl.example/lantern',
    );
  });

  it('attaches nothing when the reply names a find but cites no ref', () => {
    const reply = toSmsReply('Fanous lantern craft is on Saturday afternoon.', {
      children: [],
      now: NOW,
      activityLinks: [LANTERN],
    });
    expect(reply).toBe('Fanous lantern craft is on Saturday afternoon.');
  });

  it('drops a URL the model typed, even one a tool returned (continuity-bare-noun)', () => {
    const out = toSmsReply(`${ANSWER} ${TUMBLERS_URL}`, {
      children: [],
      now: NOW,
      activityLinks: [TUMBLERS],
    });
    expect(out).toBe(ANSWER);
  });

  it('drops a URL no tool returned and a ref no tool returned', () => {
    const out = toSmsReply('Swim is Tuesday, see https://example.com/swim. [link-abcdef]', {
      children: [],
      now: NOW,
      activityLinks: [LANTERN],
    });
    expect(out).toBe('Swim is Tuesday, see.');
  });

  it('does not delete a sentence that says ref (VIL-501)', () => {
    const soccer = 'The ref is at the field at 4.';
    expect(toSmsReply(soccer, { children: [], now: NOW })).toBe(soccer);
    const narration = 'A ref came back this time, so I can attach the page.';
    expect(toSmsReply(narration, { children: [], now: NOW, activityLinks: [TUMBLERS] })).toBe(
      narration,
    );
  });

  it('does not treat refer as the marker', () => {
    const reply = toSmsReply('Text this if you want to refer a friend.', {
      children: [],
      now: NOW,
    });
    expect(reply).toBe('Text this if you want to refer a friend.');
  });

  it('cites a page from a reply in any script', () => {
    const zh = `周六下午北约克中央图书馆有灯笼手工活动。[${LANTERN.ref}]`;
    expect(toSmsReply(zh, { children: [], now: NOW, activityLinks: [LANTERN] })).toBe(
      '周六下午北约克中央图书馆有灯笼手工活动。 https://tpl.example/lantern',
    );
  });
});

/**
 * Several short bubbles on a 1:1 iMessage turn. The model leaves a blank line between
 * bubbles; everything else `toSmsReply` does still happens, once per bubble. A cited
 * page is a bubble of its own right after the pick that cited it. The offer, referral and
 * nearby count ride the last bubble of words, which is where the skill puts the one question.
 */
describe('toSmsBubbles', () => {
  const PAGE = { ref: linkRef('https://tpl.example/lantern'), url: 'https://tpl.example/lantern' };
  const OFFER_LINE = 'Want me to send the full plan?';

  it('splits on blank lines and flattens each paragraph on its own', () => {
    const raw =
      '**Swim** is Saturday at 10.\n\nBring a towel,\nand goggles.\n\n\n  \n- Pool opens at 9:45.';

    expect(toSmsBubbles(raw, { children: [], now: NOW, bubbles: true })).toEqual([
      'Swim is Saturday at 10.',
      'Bring a towel, and goggles.',
      'Pool opens at 9:45.',
    ]);
  });

  it('turns a literal backslash-n between listings into separate bubbles', () => {
    const raw = 'Ultra Swim 1, Mondays 5:00 PM.\\nGuardian Swim 1, Saturdays 9:00 AM.';
    expect(toSmsBubbles(raw, { children: [], now: NOW, bubbles: true })).toEqual([
      'Ultra Swim 1, Mondays 5:00 PM.',
      'Guardian Swim 1, Saturdays 9:00 AM.',
    ]);
  });

  it('drops a paragraph that flattens to nothing', () => {
    const raw = 'Swim is Saturday.\n\n```\nnotes\n```\n\nBring a towel.';

    expect(toSmsBubbles(raw, { children: [], now: NOW, bubbles: true })).toEqual([
      'Swim is Saturday.',
      'Bring a towel.',
    ]);
  });

  it('puts each cited page in its own bubble right after its pick', () => {
    const raw = `Fanous lantern craft is Saturday at North York. [${PAGE.ref}]\n\nWant me to hold a spot?`;

    expect(
      toSmsBubbles(raw, { children: [], now: NOW, activityLinks: [PAGE], bubbles: true }),
    ).toEqual([
      'Fanous lantern craft is Saturday at North York.',
      'https://tpl.example/lantern',
      'Want me to hold a spot?',
    ]);
  });

  it('sends a ref that stood alone as a page bubble after the previous bubble', () => {
    const raw = `Lantern craft is Saturday.\n\n[${PAGE.ref}]`;

    expect(
      toSmsBubbles(raw, { children: [], now: NOW, activityLinks: [PAGE], bubbles: true }),
    ).toEqual(['Lantern craft is Saturday.', 'https://tpl.example/lantern']);
  });

  it('gives two picks their own pages, each page alone in its bubble', () => {
    const second = {
      ref: linkRef('https://tpl.example/market'),
      url: 'https://tpl.example/market',
    };
    const raw = `Winter lights Saturday evening. [${PAGE.ref}]\n\nSanta photos in the afternoon. [${second.ref}]`;

    expect(
      toSmsBubbles(raw, { children: [], now: NOW, activityLinks: [PAGE, second], bubbles: true }),
    ).toEqual([
      'Winter lights Saturday evening.',
      PAGE.url,
      'Santa photos in the afternoon.',
      second.url,
    ]);
  });

  it('sends the offer as the final bubble when a page follows the last pick', () => {
    const raw = `Lantern craft is Saturday. [${PAGE.ref}]`;

    expect(
      toSmsBubbles(raw, {
        children: [],
        now: NOW,
        activityLinks: [PAGE],
        planOffer: OFFER_LINE,
        bubbles: true,
      }),
    ).toEqual(['Lantern craft is Saturday.', PAGE.url, OFFER_LINE]);
  });

  it('never puts two addresses in one bubble when a paragraph cites two pages', () => {
    const second = {
      ref: linkRef('https://tpl.example/market'),
      url: 'https://tpl.example/market',
    };
    const raw = `Lights and a market. [${PAGE.ref}] [${second.ref}]`;

    expect(
      toSmsBubbles(raw, { children: [], now: NOW, activityLinks: [PAGE, second], bubbles: true }),
    ).toEqual(['Lights and a market.', PAGE.url]);
  });

  it('does not leave a four-sentence offer as one bubble', () => {
    const offer =
      'Want the full plan? I can send the week. It has the times. Reply if you want it.';
    const bubbles = toSmsBubbles('Swim is Saturday.', {
      children: [],
      now: NOW,
      planOffer: offer,
      bubbles: true,
    });
    expect(bubbles[0]).toBe('Swim is Saturday.');
    expect(bubbles.slice(1).join(' ')).toBe(offer);
    for (const bubble of bubbles.slice(1)) {
      const sentences = bubble.split(/(?<=[.!?])\s+/u).filter((part) => part.length > 0);
      expect(sentences.length).toBeLessThanOrEqual(2);
      expect(bubble.length).toBeLessThanOrEqual(160);
    }
  });

  it('appends the plan offer to the last bubble', () => {
    const raw = 'Try a gradual fade.\n\nStart at bedtime.';

    expect(
      toSmsBubbles(raw, { children: [], now: NOW, planOffer: OFFER_LINE, bubbles: true }),
    ).toEqual(['Try a gradual fade.', 'Start at bedtime. Want me to send the full plan?']);
  });

  it('sends the offer once when the model wrote it as its own last bubble', () => {
    const raw = `Try a gradual fade.\n\n${OFFER_LINE}`;

    expect(
      toSmsBubbles(raw, { children: [], now: NOW, planOffer: OFFER_LINE, bubbles: true }),
    ).toEqual(['Try a gradual fade. Want me to send the full plan?']);
  });

  it('reads the nearby naming check across every bubble and appends the count to the last', () => {
    const nearby = {
      clause: '3 families near you say Riverdale storytime is worth it.',
      title: 'Riverdale storytime',
      otherTitles: ['Wychwood swim'],
    };
    const raw = 'Riverdale storytime runs Saturdays at 10.\n\nIt fills up fast.';

    expect(toSmsBubbles(raw, { children: [], now: NOW, nearby, bubbles: true })).toEqual([
      'Riverdale storytime runs Saturdays at 10.',
      'It fills up fast. 3 families near you say Riverdale storytime is worth it.',
    ]);
  });

  it('redacts a teen name in every bubble', () => {
    const raw = 'Nora has a shift Thursday.\n\nNora can take the bus.';

    expect(toSmsBubbles(raw, { children: [TEEN], now: NOW, bubbles: true })).toEqual([
      'your kid has a shift Thursday.',
      'your kid can take the bus.',
    ]);
  });

  it('refuses to emit an empty set', () => {
    expect(() => toSmsBubbles('\n\n**  **\n\n', { children: [], now: NOW, bubbles: true })).toThrow(
      /empty/,
    );
  });

  it('is exactly toSmsReply, as one bubble, when bubbles are off', () => {
    const inputs: Array<[string, Parameters<typeof toSmsReply>[1]]> = [
      ['Swim is Saturday.\n\nBring a towel.', { children: [], now: NOW }],
      [
        'Try a gradual fade.\n\nStart at bedtime.',
        { children: [], now: NOW, planOffer: OFFER_LINE },
      ],
      [
        `Lantern craft is Saturday. [${PAGE.ref}]`,
        { children: [], now: NOW, activityLinks: [PAGE] },
      ],
      ['Nora has a shift Thursday.', { children: [TEEN], now: NOW }],
    ];
    for (const [raw, args] of inputs) {
      expect(toSmsBubbles(raw, { ...args, bubbles: false })).toEqual([toSmsReply(raw, args)]);
    }
    expect(
      toSmsBubbles('Swim is Saturday.\n\nBring a towel.', {
        children: [],
        now: NOW,
        bubbles: false,
      }),
    ).toEqual(['Swim is Saturday. Bring a towel.']);
  });
});

describe('the bubble break inside one reply string', () => {
  it('joins bubbles with a line break and keeps every other whitespace a space', () => {
    expect(joinReplyBubbles(['Swim is  Saturday.', 'Bring a towel,\nand goggles.'])).toBe(
      'Swim is Saturday.\nBring a towel, and goggles.',
    );
  });

  it('splits on every line break and drops blank bubbles', () => {
    expect(splitReplyBubbles('Swim is Saturday.\n\n  Bring a towel.  \nGoggles too.')).toEqual([
      'Swim is Saturday.',
      'Bring a towel.',
      'Goggles too.',
    ]);
  });

  it('round-trips a set', () => {
    const set = ['Swim is Saturday.', 'Bring a towel.'];
    expect(splitReplyBubbles(joinReplyBubbles(set))).toEqual(set);
  });
});

describe("pageBubbles (Kat style on Hale's own texts)", () => {
  const SWIM = 'https://www.toronto.ca/fixture/parent-and-tot-swim';
  const GYM = 'https://www.toronto.ca/fixture/tiny-gym';

  it('takes each page out of its words into a bubble of its own, right after them', () => {
    expect(pageBubbles(`Swim at Wellesley has room Saturday: ${SWIM}`, [SWIM])).toEqual([
      'Swim at Wellesley has room Saturday',
      SWIM,
    ]);
  });

  it('keeps every page of a paragraph, in the order the words carried them', () => {
    expect(pageBubbles(`Swim Saturday ${SWIM} and Tiny Gym Sunday ${GYM}.`, [GYM, SWIM])).toEqual([
      'Swim Saturday and Tiny Gym Sunday.',
      SWIM,
      GYM,
    ]);
  });

  it('one bubble per paragraph, and a page goes after the paragraph that carried it', () => {
    expect(
      pageBubbles(`Swim has room Saturday ${SWIM}\n\nWant the Sunday one too?`, [SWIM]),
    ).toEqual(['Swim has room Saturday', SWIM, 'Want the Sunday one too?']);
  });

  it('adds no page the words did not carry, and guesses none from the words', () => {
    expect(pageBubbles('Swim has room Saturday. https://elsewhere.example/x', [SWIM])).toEqual([
      'Swim has room Saturday. https://elsewhere.example/x',
    ]);
  });

  it('takes the longer of two pages that share a start whole', () => {
    const deep = `${SWIM}?session=sat`;
    expect(pageBubbles(`Book it here ${deep}`, [SWIM, deep])).toEqual(['Book it here', deep]);
  });

  it('a page on its own line is its own bubble with nothing lost', () => {
    expect(pageBubbles(`Swim has room Saturday.\n${SWIM}`, [SWIM])).toEqual([
      'Swim has room Saturday.',
      SWIM,
    ]);
  });

  it('keeps a CJK sentence whole around the page', () => {
    expect(pageBubbles(`周六游泳课有位置了 ${SWIM} 。`, [SWIM])).toEqual([
      '周六游泳课有位置了。',
      SWIM,
    ]);
  });
});

describe('settleKatReplyBubbles', () => {
  const PAGE = 'https://www.toronto.ca/fixture/parent-and-tot-swim';
  const LONG =
    'Saturday parent and child swim at the Wellesley pool starts at ten and it fits a four year old who already likes being in the water with you on a weekend morning';

  it('keeps one sentence whole past 160 characters and keeps the page its own bubble', () => {
    expect(LONG.length).toBeGreaterThan(160);
    const bubbles = settleKatReplyBubbles([LONG, PAGE]);
    expect(bubbles).toEqual([LONG, PAGE]);
  });

  it('keeps each single-newline line when kat breaks are opened', () => {
    const lines = ['Swim is Saturday at 10.', 'Wellesley pool, drop in.', 'Want me to add it?'];
    const raw = lines.join('\n');
    expect(lines.join(' ').length).toBeLessThanOrEqual(80);
    expect(toSmsBubbles(raw, { children: [], now: NOW, bubbles: true })).toEqual([lines.join(' ')]);
    expect(
      settleKatReplyBubbles(
        toSmsBubbles(katReplyBreaks(raw), { children: [], now: NOW, bubbles: true }),
      ),
    ).toEqual(lines);
  });

  it('keeps one sentence with no pause whole through 120 characters', () => {
    const sentence =
      'Croque Matin is drop-in, so no sign-up needed - you can just show up between 10 and 11 AM.';
    expect(sentence.length).toBeGreaterThan(80);
    expect(sentence.length).toBeLessThanOrEqual(120);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      expect(settleKatReplyBubbles([sentence])).toEqual([sentence]);
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it('keeps a sentence through 160 characters, including a place, a price, and a date', () => {
    const delpark =
      'Saturday parent and tot swim starts Jan 3 at Delpark Homes Community Centre, for ages 4 and up ($274).';
    const price =
      'Register for the Saturday class ($189 if paid by Dec 22). It is at the community centre near the park.';
    expect(delpark.length).toBeGreaterThan(80);
    expect(delpark.length).toBeLessThanOrEqual(160);
    expect(settleKatReplyBubbles([delpark])).toEqual([delpark]);
    expect(delpark).toContain('at Delpark Homes Community Centre');
    const bubbles = settleKatReplyBubbles([price]);
    expect(bubbles[0]).toContain('($189 if paid by Dec 22)');
    expect(bubbles.some((bubble) => bubble.endsWith('Dec'))).toBe(false);
    expect(bubbles.some((bubble) => bubble.endsWith(','))).toBe(false);
    expect(bubbles.some((bubble) => bubble.endsWith(':'))).toBe(false);
    expect(bubbles.join(' ')).toBe(price);
  });

  it('leaves a short bubble as the model wrote it', () => {
    expect(settleKatReplyBubbles(['Swim is Saturday at ten.'])).toEqual([
      'Swim is Saturday at ten.',
    ]);
  });

  it('keeps a colon inside the sentence and drops a repeated bubble', () => {
    const sentence =
      'Here is the plan: swim on Friday morning at the pool near you and bring a towel please.';
    expect(sentence.length).toBeGreaterThan(80);
    expect(sentence.length).toBeLessThanOrEqual(120);
    expect(settleKatReplyBubbles([sentence, sentence])).toEqual([sentence]);
    expect(sentence.endsWith(':')).toBe(false);
  });

  it('breaks a one-find reply at the sentences the model wrote', () => {
    const find =
      "Nothing's on your week yet. For the weekend, there's Toddler story time at Toronto Public Library, Saturday Dec 5 at 10:30am. It fits both Mina and Jonah, and it's indoors.";
    const ask = 'Want me to add it to your week?';
    expect(find.length).toBeGreaterThan(160);
    const bubbles = settleKatReplyBubbles([find, ask]);
    const words = bubbles.filter((bubble) => bubble !== ask);
    expect(bubbles.at(-1)).toBe(ask);
    expect(words.length).toBeGreaterThan(1);
    expect(words).toContain(
      "For the weekend, there's Toddler story time at Toronto Public Library, Saturday Dec 5 at 10:30am.",
    );
    expect(words.every((bubble) => bubble.length <= 120)).toBe(true);
    expect(words.some((bubble) => bubble.endsWith(','))).toBe(false);
    expect(words.join(' ')).toBe(find);
  });

  it('breaks two sentences that together pass one phone line', () => {
    const first = "Nothing's on your week yet for Saturday.";
    const second = 'Toronto Public Library has story time at 10:30.';
    const text = `${first} ${second}`;
    expect(text.length).toBeGreaterThan(80);
    expect(text.length).toBeLessThanOrEqual(160);
    const bubbles = settleKatReplyBubbles([text]);
    expect(bubbles).toEqual([first, second]);
    expect(Math.max(...bubbles.map((bubble) => bubble.length))).toBeLessThanOrEqual(120);
  });

  it('packs the six-turn 1:1 lines to the phone bar', () => {
    const lines = [
      "Nothing's on your week yet for Saturday. Toronto Public Library has Toddler story time at 10:30am for ages 1 to 5.",
      'It fits easily. 10:30 leaves plenty of time to wrap up and get home before her 1:00 nap.',
      "It's at Toronto Public Library, though the listing doesn't name the specific branch.",
      'It starts at 10:30am.',
      "The listing doesn't say whether you can just drop in or if you need to register in advance.",
      'Anytime. Have a great Saturday.',
    ];
    const bubbles = lines.flatMap((line) => settleKatReplyBubbles([line]));
    expect(settleKatReplyBubbles([lines[2] as string])).toEqual([lines[2]]);
    expect(settleKatReplyBubbles([lines[4] as string])).toEqual([lines[4]]);
    expect(bubbles.length).toBeGreaterThanOrEqual(6);
    expect(Math.max(...bubbles.map((bubble) => bubble.length))).toBeLessThanOrEqual(120);
    expect(bubbles.some((bubble) => bubble.endsWith(','))).toBe(false);
    expect(bubbles.some((bubble) => bubble.endsWith(':'))).toBe(false);
    expect(bubbles.every((bubble) => bubble.length > 0)).toBe(true);
    expect(bubbles).toContain(
      "It's at Toronto Public Library, though the listing doesn't name the specific branch.",
    );
  });
});

describe('casual Chinese', () => {
  it('fails on 您 in a zh reply', async () => {
    const coach = await loadCronSkill('coach-channel-sms');
    const friend = await loadCronSkill('onboarding-friend');
    expect(coach.instructions).toContain('Chinese is casual, the way a friend texts, never 您.');
    expect(friend.instructions).toContain('Chinese is casual, the way a friend texts.');
    expect(friend.instructions).toContain('您');
    expect(usesFormalChineseYou('您好，这周六有游泳课。')).toBe(true);
    expect(usesFormalChineseYou('你好，这周六有游泳课。')).toBe(false);
  });

  it('says a find the way a friend would, and keeps the program name and link exact', async () => {
    const skill = await loadCronSkill('coach-kat-reply');
    expect(skill.instructions).toContain(
      "Say the find the way you'd text a friend: react to what they asked, in the first person where it fits, and name the program in plain words rather than pasting its catalogue title.",
    );
    expect(skill.instructions).toContain('real name stays exact');
    expect(skill.instructions).toContain('its link stays exact');
    expect(skill.instructions).not.toMatch(/Here's what I found|Want me to grab you a spot/);
    expect(skill.instructions).toContain('not a status line');
    expect(skill.instructions).toContain('The answer comes first');
    expect(skill.instructions).not.toContain('Say nothing is on');
  });
});
