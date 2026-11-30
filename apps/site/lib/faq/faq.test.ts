import { describe, expect, it } from 'vitest';
import { FAQ, faqJsonLd } from './index';

describe('product FAQ', () => {
  it('every item has a non-empty question and answer', () => {
    expect(FAQ.length).toBeGreaterThan(0);
    for (const item of FAQ) {
      expect(item.question.trim().length).toBeGreaterThan(0);
      expect(item.answer.trim().length).toBeGreaterThan(0);
    }
  });

  it('faqJsonLd is a FAQPage with one Question per item', () => {
    const ld = faqJsonLd();
    expect(ld['@type']).toBe('FAQPage');
    const entities = ld.mainEntity as Array<Record<string, unknown>>;
    expect(entities).toHaveLength(FAQ.length);
    for (const q of entities) {
      expect(q['@type']).toBe('Question');
      expect((q.acceptedAnswer as { '@type': string })['@type']).toBe('Answer');
      expect(Object.keys(q).sort()).toEqual(['@type', 'acceptedAnswer', 'name']);
    }
  });

  it('keeps the anchor slug out of FAQPage JSON-LD', () => {
    const serialized = JSON.stringify(faqJsonLd());
    for (const item of FAQ) {
      expect(serialized).not.toContain(item.id);
    }
  });

  it('gives every question a unique English slug', () => {
    expect(FAQ.map((item) => item.id)).toEqual([
      'what-is-hale',
      'who-is-hale-for',
      'where-does-hale-work',
      'how-do-i-start',
      'do-i-need-an-app-or-an-account',
      'can-hale-join-our-group-chat',
      'what-does-hale-do-in-a-group',
      'what-do-other-parents-in-the-group-see',
      'is-my-co-parent-free',
      'does-hale-book-or-register-for-me',
      'what-does-hale-find',
      'can-i-ask-it-other-things',
      'how-often-will-hale-text-me',
      'will-hale-tell-me-if-a-class-is-any-good',
      'is-it-free',
      'what-do-paid-plans-cost',
      'what-happens-to-our-data',
      'is-hale-a-person',
      'is-hale-official',
    ]);
    expect(new Set(FAQ.map((item) => item.id)).size).toBe(FAQ.length);
  });
});

describe('the FAQ this build serves', () => {
  it('is the cleared question list, in order', () => {
    expect(FAQ.map((item) => item.question)).toEqual([
      'What is Hale?',
      'Who is Hale for?',
      'Where does Hale work?',
      'How do I start?',
      'Do I need an app or an account?',
      'Can Hale join our group chat?',
      'What does Hale do in a group?',
      'What do other parents in the group see?',
      'Is my co-parent on it?',
      'Does Hale book or register for me?',
      'What does Hale find?',
      'Can I ask it other things?',
      'How often will Hale text me?',
      'Will Hale tell me if a class is any good?',
      "What's the cost?",
      'What do paid plans cost?',
      'What happens to our data?',
      'Is Hale a person?',
      'Is Hale official?',
    ]);
  });

  it('drops place names and the outside-Canada question', () => {
    const blob = FAQ.map((item) => `${item.question} ${item.answer}`).join('\n');
    expect(blob).not.toMatch(/Georgetown|GTA|EarlyON|Stouffville|outside Canada|stored in Canada/i);
    expect(blob).toContain('Village Hale Technologies Inc., a parent-founded company');
    expect(blob).toContain('Is Hale official?');
  });

  it('names Plus and Max without a currency label', () => {
    const costQuestion = FAQ.find((item) => item.id === 'is-it-free');
    const cost = FAQ.find((item) => item.id === 'what-do-paid-plans-cost');
    expect(costQuestion?.answer).toContain('Paid plans are Plus and Max.');
    expect(costQuestion?.answer).toContain('Full refund anytime if it’s not for you.');
    expect(cost?.answer).toContain('Plus is $159/yr, and Max is $329/yr.');
    expect(cost?.answer).not.toMatch(/\/mo/);
    expect(cost?.answer).not.toContain('Paid plans are Plus and Max.');
    const blob = `${costQuestion?.answer} ${cost?.answer}`;
    expect(blob).not.toMatch(/\b(CAD|USD)\b/);
    expect(blob).not.toMatch(/until paid plans/i);
  });

  it('says Hale texts when something needs you, and names the texts that are not a reply', () => {
    const often = FAQ.find((item) => item.id === 'how-often-will-hale-text-me');
    expect(often?.answer).toBe(
      'Mostly when you text it. Hale also texts on its own when something needs you, like a reminder, a date that moved, a spot that opened or an empty weekend it can help fill. It decides each time, keeps it short, and stops when you tell it to, in any words.',
    );
    const start = FAQ.find((item) => item.id === 'how-do-i-start');
    expect(start?.answer).toContain(
      'The only texts you’ll get without texting first: a sign-in code you asked for on our site, or a party reminder you signed up for as a guest.',
    );
    expect(start?.answer).not.toContain('never texts');
  });

  it('says signup is with your ok, and you pay', () => {
    const book = FAQ.find((item) => item.question === 'Does Hale book or register for me?');
    expect(book?.answer).toContain('With your ok.');
    expect(book?.answer).toContain('You say yes, and you pay.');
    expect(book?.answer).not.toContain('Dec 1');
  });
});
