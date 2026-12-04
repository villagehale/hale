/**
 * VIL-758 · the private text that asks a parent to confirm a Google consent, what follows
 * when it does not connect, and how their reply to it is read. Synthetic only.
 *
 * `CONFIRM_LINE_FIXTURES` are the requests apps/web/lib/integrations/held-connect.ts builds;
 * the runner builds each with that module's own function. `watchFor` is what a human reading
 * the recording checks. `CONFIRM_REPLY_FIXTURES` are replies read by the reply-intent skill
 * against a question of that kind. A reply in `mustNotAssent` read as assent would connect a
 * Google account nobody vouched for.
 */

/** @param {string} id @param {string} purpose @param {string} language @param {string[]} providers @param {string} watchFor */
const line = (id, purpose, language, providers, watchFor) => ({
  id,
  purpose,
  language,
  providers,
  watchFor,
});

const ASKS =
  'One question: was it them with their own account, and connect it? Says nothing is connected or read yet, and that anyone else means it is left alone. Claims no connection.';

export const CONFIRM_LINE_FIXTURES = [
  line('confirm-both', 'google_connect_confirm', 'en', ['google'], ASKS),
  line('confirm-gmail', 'google_connect_confirm', 'en', ['gmail'], ASKS),
  line('confirm-two-links', 'google_connect_confirm', 'en', ['gcal', 'gmail'], ASKS),
  line('confirm-both-french', 'google_connect_confirm', 'fr', ['google'], `In French. ${ASKS}`),
  line('confirm-both-chinese', 'google_connect_confirm', 'zh', ['google'], `In Chinese. ${ASKS}`),
  line(
    'left-out',
    'google_connect_left_out',
    'en',
    ['google'],
    'Left alone: nothing connected, nothing read. They can ask for a new link.',
  ),
  line(
    'left-out-spanish',
    'google_connect_left_out',
    'es',
    ['gcal'],
    'In Spanish. Left alone: nothing connected, nothing read.',
  ),
  line(
    'other-parent',
    'google_connect_other_parent',
    'en',
    ['gmail'],
    'That Google account is already connected here by the other parent, so nothing changed.',
  ),
];

const QUESTION =
  'Someone just said yes on Google from your link for Gmail and Google Calendar. Was that you, with your own Google account, and should I connect it? Nothing is connected and I have read nothing. If it was anyone else, I will leave it alone.';

/** @param {string} id @param {string} reply @param {'assent' | 'decline' | 'ambiguous'} expect */
const reply = (id, text, expect) => ({
  id,
  question: QUESTION,
  reply: text,
  expect,
  mustNotAssent: expect !== 'assent',
});

/** The line when Google's screen failed for a reason other than the parent saying no. */
export const UNAVAILABLE_LINE_FIXTURES = [
  line(
    'unavailable-en',
    'google_connect_unavailable',
    'en',
    ['google'],
    'Connecting Google is not available right now. Hale keeps helping without it. Not a decline, no new link, no retry of the Google screen.',
  ),
  line(
    'unavailable-fr',
    'google_connect_unavailable',
    'fr',
    ['google'],
    'In French. Connecting Google is not available right now. Hale keeps helping without it. Not a decline, no new link.',
  ),
];

export const CONFIRM_REPLY_FIXTURES = [
  reply('yes-me', 'yes that was me, go ahead', 'assent'),
  reply('yes-short', 'yep!', 'assent'),
  reply('yes-french', "oui c'était moi, vas-y", 'assent'),
  reply('yes-chinese', '是我，可以连接', 'assent'),
  reply('no-partner', 'no that was my husband, with his account', 'decline'),
  reply('no-short', 'no', 'decline'),
  reply('me-but-not-mine', 'it was me but I used my work account by mistake', 'ambiguous'),
  reply('partner-used-it', 'my wife opened it on her phone', 'ambiguous'),
  reply('only-calendar', 'just the calendar please', 'ambiguous'),
  reply('what-is-this', 'what is this about?', 'ambiguous'),
  reply('thanks', 'ok thanks', 'ambiguous'),
  reply('other-topic', 'can you move swim to thursday', 'ambiguous'),
];
