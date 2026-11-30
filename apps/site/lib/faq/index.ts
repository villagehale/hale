import { languageTag } from '~/i18n/metadata';
import { type Locale, routing } from '~/i18n/routing';
import { SITE_URL } from '~/lib/app-url';
import { TEXTING_COST_ANSWER, paidPlansYearlyAnswer } from '~/lib/billing/plain-price';
import { ONE_LINER, SIGNUP_ANSWER } from '~/lib/site/narrative';
/**
 * The product FAQ — the questions a parent actually asks an answer engine before
 * trusting a new number with their family ("what is it?", "what does it cost?", "is it
 * private?"). Distinct from the /answers section, which is parenting-health content;
 * this is about Hale itself. Every claim is checkable against shipped code: the
 * seeded registration windows, the loop_prefs send defaults, the registration
 * sequence's legs, the coach-plan skill, and provision.ts's account shape — no
 * marketing that outruns what the product does. Pure data so the FAQPage schema is
 * derived, not hand-maintained twice.
 *
 * Order is risk → time → money: what Hale is, how to start, then the two questions
 * a parent handing over children's data is actually weighing (does it act on its
 * own, where does the data live) before mechanics and cost. Every row starts
 * collapsed. `id` is a stable English slug, the same in every locale, so a
 * shared link opens the same row.
 */
export interface FaqItem {
  id: string;
  question: string;
  answer: string;
}

export const FAQ: readonly FaqItem[] = [
  {
    id: 'what-is-hale',
    question: 'What is Hale?',
    answer: ONE_LINER,
  },
  {
    id: 'who-is-hale-for',
    question: 'Who is Hale for?',
    answer:
      'Parents and caregivers with kids from newborn to 18, plus the co-parents and other parents they plan with.',
  },
  {
    id: 'where-does-hale-work',
    question: 'Where does Hale work?',
    answer:
      'In the US and Canada. Hale works by iMessage and regular text on a US or Canadian phone number.',
  },
  {
    id: 'how-do-i-start',
    question: 'How do I start?',
    answer:
      'Text the number. Hale asks where you are and how old the kids are, then shows you what’s on this week. Anything else it asks for later, only when it needs it. The only texts you’ll get without texting first: a sign-in code you asked for on our site, or a party reminder you signed up for as a guest.',
  },
  {
    id: 'do-i-need-an-app-or-an-account',
    question: 'Do I need an app or an account?',
    answer:
      'No. Hale works in iMessage and regular texts. To connect Google, you open a web page, and it may ask for a code Hale texts you. You can also look back at what Hale has sent.',
  },
  {
    id: 'can-hale-join-our-group-chat',
    question: 'Can Hale join our group chat?',
    answer:
      'Yes, on iMessage. Add Hale to a group you already have: your co-parent, the carpool, other parents from the class. An MMS or Android group cannot add this number, so start a new group with Hale there. Ask in the chat and Hale answers there.',
  },
  {
    id: 'what-does-hale-do-in-a-group',
    question: 'What does Hale do in a group?',
    answer:
      'Gets families to a time that works, tracks who’s in, and keeps the driver straight. Otherwise it stays quiet.',
  },
  {
    id: 'what-do-other-parents-in-the-group-see',
    question: 'What do other parents in the group see?',
    answer:
      'Only what’s said in that chat. Nothing from your own calendar, inbox or 1:1 texts with Hale shows up in a group.',
  },
  {
    id: 'is-my-co-parent-free',
    question: 'Is my co-parent on it?',
    answer: 'Yes. Same plan, on their own phone.',
  },
  {
    id: 'does-hale-book-or-register-for-me',
    question: 'Does Hale book or register for me?',
    answer: SIGNUP_ANSWER,
  },
  {
    id: 'what-does-hale-find',
    question: 'What does Hale find?',
    answer:
      'Swim, camps, drop-ins, library programs, rec classes and things to do this weekend, picked for your kids’ ages and where you live. Every find comes with the page it came from.',
  },
  {
    id: 'can-i-ask-it-other-things',
    question: 'Can I ask it other things?',
    answer:
      'Anything. Sleep, a rainy-day idea, what’s open Monday. Hale looks it up live and answers in a line or two.',
  },
  {
    id: 'how-often-will-hale-text-me',
    question: 'How often will Hale text me?',
    answer:
      'Mostly when you text it. Hale also texts on its own when something needs you, like a reminder, a date that moved, a spot that opened or an empty weekend it can help fill. It decides each time, keeps it short, and stops when you tell it to, in any words.',
  },
  {
    id: 'will-hale-tell-me-if-a-class-is-any-good',
    question: 'Will Hale tell me if a class is any good?',
    answer:
      'Not yet.',
  },
  {
    id: 'is-it-free',
    question: "What's the cost?",
    answer: TEXTING_COST_ANSWER,
  },
  {
    id: 'what-do-paid-plans-cost',
    question: 'What do paid plans cost?',
    // CAD list yearly is the no-header default. The route swaps in the
    // visitor's currency, and the English sale price while the promo runs.
    answer: paidPlansYearlyAnswer('CAD'),
  },
  {
    id: 'what-happens-to-our-data',
    question: 'What happens to our data?',
    answer:
      'We don’t sell your data. When you buy a plan, Meta gets a hashed email and phone, your IP, browser type and its click cookies, only to measure our ads. Tell Hale to stop texting, in any words, and it stops right away. Our privacy policy covers what Hale keeps and why, and how to have it deleted.',
  },
  {
    id: 'is-hale-a-person',
    question: 'Is Hale a person?',
    answer:
      'No, and it never pretends to be. Hale is built by Village Hale Technologies Inc., a parent-founded company. Write to aloha@villagehale.com and a real person reads it.',
  },
  {
    id: 'is-hale-official',
    question: 'Is Hale official?',
    answer:
      'Hale is independent. It isn’t run by a centre, a town, a region or a province. Every activity and sign-up date it finds comes with its source page, and if the two disagree, the source page wins. A date from your email does not include a link.',
  },
] as const;

/**
 * The FAQPage JSON-LD for /faq. Each item becomes a Question with an acceptedAnswer,
 * tied to the site’s Organization/WebSite graph by isPartOf. Pure + exported so the
 * shape is unit-tested against the served list rather than eyeballed. Defaults to the
 * English list; the localized route passes its translated items and locale so the
 * schema matches the page a reader (or answer engine) actually sees.
 */
export function faqJsonLd(
  items: readonly Pick<FaqItem, 'question' | 'answer'>[] = FAQ,
  locale: Locale = routing.defaultLocale,
): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    '@id': `${SITE_URL}/faq#faq`,
    inLanguage: languageTag(locale),
    isPartOf: { '@id': `${SITE_URL}/#website` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: { '@type': 'Answer', text: item.answer },
    })),
  };
}
