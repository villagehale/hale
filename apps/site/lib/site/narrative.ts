/**
 * Approved site copy. The homepage headline, the line under it, and the
 * one-liner are three different sentences. The homepage share card paints H1.
 * Pillar titles stay the 11-23 names.
 */

/** Homepage hero, line 1. Share cards, the tab title, and About keep H1. */
export const H1_LEAD = 'Hale signs your kids up.';

/** Homepage hero, line 2. The highlighter sits on this line only. */
export const H1_BRUSH = 'You just say yes.';

export const H1 = 'An AI family agent that signs your kids up. You say yes.';

export const PAGE_TITLE = `Hale: ${H1}`;

/**
 * og:description and twitter:description. Each sentence names Hale once.
 * The line under the homepage H1 is HERO_SUB.
 */
export const HERO_SHARE =
  'Hale finds swim, skating, art and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You just tap to pay.';

/** The line under the homepage H1. */
export const HERO_SUB =
  'Swim, skating, camps, and city rec across the US and Canada \u2014 handled over text.';

export const ONE_LINER = `Hale is an AI family agent. ${HERO_SHARE}`;

/** Mission quote with the retired plate clause removed. The age span stays. */
export const MISSION =
  'Every parent should have someone who knows the family. Across every stage of childhood, from the first months to almost grown.';

/** About bullet with the retired year clause removed. */
export const AGE_SPAN = 'From the first months to almost grown, not one season or one app.';

/** The third pillar carries the consent line. */
export const GETS_THE_SPOT_UNTIL = 'with your ok';

export const PLUS_SIGNUP_LINE = 'Signs them up with your ok.';

/** The refund address. One constant, so the mailto and the visible address stay the same sentence. */
export const REFUND_EMAIL = 'aloha@villagehale.com';

/** Pillar titles are the approved names. Sub-lines are the shipped lines. */
export const PILLARS = [
  { title: 'Knows your family', sub: 'Your family' },
  { title: 'Finds what fits', sub: 'It finds it' },
  { title: 'Gets the spot', sub: GETS_THE_SPOT_UNTIL },
  { title: 'Runs the group chat', sub: 'With the other families' },
] as const;

export const TEXT_FIRST_TERMS = 'Text Hale to start. Standard message rates apply.';

export const SIGNUP_ANSWER = 'With your ok. You say yes, and you pay.';

export const TEXTING_COST_QUESTION = 'What does texting Hale cost?';
