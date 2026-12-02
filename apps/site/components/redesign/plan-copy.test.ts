import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Locale } from '~/i18n/routing';
import { FAQ } from '~/lib/faq/index';
import CheckoutSuccessPage from '../../app/[locale]/checkout/success/page.js';
import FaqPage from '../../app/[locale]/faq/page.js';
import LandingPage from '../../app/[locale]/page.js';
import PricingPage from '../../app/[locale]/pricing/page.js';

const CHECKOUT_REF = createHash('sha256').update('cs_test_max').digest('hex').slice(0, 32);

vi.mock('next/headers', () => ({
  headers: vi.fn(),
  cookies: async () => ({ toString: () => `hale_co_${CHECKOUT_REF}=cs_test_max..` }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

/**
 * VIL-802. Max is an outcome, with no priority-support line in any language,
 * no superlative on the plan cards, and an FAQ answer that matches what Hale sends.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));

const PRIORITY = ['Priority ' + 'support', 'Soutien ' + 'prioritaire', '优先' + '支持'];

const MAX_LINE: Record<Locale, string> = {
  en: 'Searches deeper and watches more spots and signups at once.',
  fr: 'Cherche plus en profondeur et surveille plus de places et d’inscriptions à la fois.',
  zh: '搜索更深入，同时盯着更多名额和报名。',
};

const MAX_TAG: Record<Locale, string> = {
  en: 'It watches more at once.',
  fr: 'Il surveille plus à la fois.',
  zh: '它同时盯得更多。',
};

const NUDGE: Record<Locale, string> = {
  en: 'A nudge when a weekend\u2019s empty',
  fr: 'Un petit coup de pouce quand la fin de semaine est vide',
  zh: '周末空着的时候提你一句',
};

const DIFF: Record<Locale, string> = {
  en: 'Max searches deeper and watches more spots and signups at once. Unlimited chat, on your own or in a group, up to 30 texts an hour on one number, 30 answers an hour in a group, and 20 full replies an hour per parent.',
  fr: 'Max cherche plus en profondeur et surveille plus de places et d’inscriptions à la fois. Textos illimités, pour toi ou dans un groupe : jusqu’à 30 textos l’heure pour un numéro, 30 réponses l’heure dans un groupe, et 20 réponses complètes l’heure par parent.',
  zh: 'Max 搜索更深入，同时盯着更多名额和报名。聊天不限量，自己聊或者在群里：一个号码一小时最多 30 条，一个群一小时最多 30 条回复，一个家长一小时 20 条完整回复。',
};

const HOW_OFTEN =
  'Mostly when you text it. Hale also texts on its own when something needs you, like a reminder, a date that moved, a spot that opened or an empty weekend it can help fill. It decides each time, keeps it short, and stops when you tell it to, in any words.';

const HOW_OFTEN_I18N: Record<Exclude<Locale, 'en'>, string> = {
  fr: 'Surtout quand tu le textes. Hale t’écrit aussi de lui-même quand quelque chose a besoin de toi, comme un rappel, une date qui a bougé, une place qui s’est libérée ou une fin de semaine vide qu’il peut aider à remplir. Il décide à chaque fois, reste bref, et arrête quand tu le lui dis, avec tes mots.',
  zh: '大多是你发消息给它的时候。有事需要你，Hale 也会自己发，比如一个提醒、改了的日期、空出的名额，或者一个空周末它可以帮忙填上。每次由它来定，写得很短，你让它停，怎么说都行。',
};

const locales = ['en', 'fr', 'zh'] as const;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(tsx?|json|css|mjs|md|txt)$/.test(name)) out.push(path);
  }
  return out;
}

const textCard = 'fr' + 'ee';

function tier(html: string, kind: string): string {
  const marker = `hs-tier t-${kind}`;
  const at = html.indexOf(marker);
  expect(at, kind).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<li', at);
  const next = html.indexOf('<li class="hs-tier', at + marker.length);
  const end = next === -1 ? html.indexOf('</ol>', at) : next;
  return html.slice(start, end);
}

function checks(card: string): string {
  const at = card.indexOf('hs-checks');
  expect(at).toBeGreaterThan(-1);
  return card.slice(at);
}

function visible(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

describe('VIL-802 plan and FAQ copy', () => {
  it('has no priority-support line anywhere in the site, in any language', () => {
    const hits: string[] = [];
    for (const path of walk(root)) {
      const text = readFileSync(path, 'utf8');
      for (const phrase of PRIORITY) {
        if (text.toLowerCase().includes(phrase.toLowerCase())) {
          hits.push(`${relative(root, path)}: ${phrase}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('drops the empty-weekend nudge and describes Max without a superlative or a number', async () => {
    for (const line of Object.values(MAX_LINE)) {
      expect(line).not.toMatch(/\d/);
      expect(line).not.toMatch(/\b(highest|most)\b/i);
    }
    for (const locale of locales) {
      const params = Promise.resolve({ locale });
      const home = renderToStaticMarkup(await LandingPage({ params }));
      const pricing = renderToStaticMarkup(await PricingPage({ params }));
      for (const html of [home, pricing]) {
        expect(html).not.toContain(NUDGE[locale]);
        for (const phrase of PRIORITY) {
          expect(html.toLowerCase()).not.toContain(phrase.toLowerCase());
        }
        const max = tier(html, 'max');
        const text = visible(max);
        expect(text).toContain(MAX_TAG[locale]);
        expect(text).toContain(MAX_LINE[locale]);
        expect(text).not.toMatch(/\b(highest|most)\b/i);
        expect(visible(checks(max))).not.toMatch(/\d/);
        expect(visible(tier(html, textCard))).not.toContain(NUDGE[locale]);
      }
      expect(pricing).toContain(DIFF[locale]);
    }
  });

  it('uses the decided FAQ answer, and names the texts that are not a reply', async () => {
    const often = FAQ.find((item) => item.id === 'how-often-will-hale-text-me');
    expect(often?.answer).toBe(HOW_OFTEN);
    const start = FAQ.find((item) => item.id === 'how-do-i-start');
    expect(start?.answer).toContain(
      'The only texts you’ll get without texting first: a sign-in code you asked for on our site, or a party reminder you signed up for as a guest.',
    );
    expect(start?.answer).not.toContain('never texts');

    const en = renderToStaticMarkup(await FaqPage({ params: Promise.resolve({ locale: 'en' }) }));
    expect(en).toContain(HOW_OFTEN);
    const fr = renderToStaticMarkup(await FaqPage({ params: Promise.resolve({ locale: 'fr' }) }));
    expect(fr).toContain(HOW_OFTEN_I18N.fr);
    const zh = renderToStaticMarkup(await FaqPage({ params: Promise.resolve({ locale: 'zh' }) }));
    expect(zh).toContain(HOW_OFTEN_I18N.zh);
    for (const html of [en, fr, zh]) {
      for (const phrase of PRIORITY) {
        expect(html.toLowerCase()).not.toContain(phrase.toLowerCase());
      }
    }
  });

  it('names the Max outcome on the checkout card and leaves the support claim off', async () => {
    vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+14165550199');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('pricing-checkout')) {
          return new Response(
            JSON.stringify({
              direct: true,
              bound: false,
              phone: '+14165550100',
              tier: 'family',
              status: 'sent',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            transactionId: 'cs_test_max',
            value: 99,
            currency: 'CAD',
            paid: true,
            tier: 'family',
          }),
          { status: 200 },
        );
      }),
    );
    for (const locale of locales) {
      const html = renderToStaticMarkup(
        await CheckoutSuccessPage({
          params: Promise.resolve({ locale }),
          searchParams: Promise.resolve({ checkout_ref: CHECKOUT_REF }),
        }),
      );
      const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
      expect(main, locale).toContain(MAX_LINE[locale]);
      expect(MAX_LINE[locale]).not.toMatch(/\d/);
      expect(main, locale).not.toMatch(/\b(highest|most)\b/i);
      for (const phrase of PRIORITY) {
        expect(main.toLowerCase(), locale).not.toContain(phrase.toLowerCase());
      }
    }
  });
});
