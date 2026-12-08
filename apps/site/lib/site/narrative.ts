/**
 * Approved site copy. The homepage headline, the line under it, and the
 * one-liner are three different sentences. The homepage share card paints H1.
 * Pillar titles stay the 11-23 names.
 */

export const H1_LEAD = 'An AI family agent for your home.';

export const H1_BRUSH = 'You say yes.';

export const H1 = `${H1_LEAD} ${H1_BRUSH}`;

export const PAGE_TITLE = `Hale: ${H1}`;

/**
 * The first sentence of the hero sub. og:description and twitter:description
 * use this one line. The second sentence, about how to reach Hale, stays on
 * the page.
 */
export const HERO_SHARE =
  'Hale finds what fits, you say yes, Hale fills in the registration and puts it on your calendar; you tap to pay.';

/** The line under the homepage H1. Longer than the one-liner, and not the search snippet. */
export const HERO_SUB = `${HERO_SHARE} Text it one-on-one or add it to a group chat.`;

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
