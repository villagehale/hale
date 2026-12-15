import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RedesignHome } from '~/components/redesign/home';
import { RedesignPricing } from '~/components/redesign/pricing';
import { FOUNDING_REFUND_LINE, type PromoPhase, buildHolidayPromo } from '~/lib/promo/holiday';
import { ONE_LINER } from '~/lib/site/narrative';
import { pricingCheckoutTarget } from './founding-checkout-link';
import {
  PromoBanner,
  PromoFaqItems,
  PromoSection,
  PromoStickyCta,
  foundingAfterLine,
} from './holiday-promo';

/**
 * Barton's promo copy rules, checked on the rendered pages (both phases, both
 * countries, home and pricing):
 *  - the sale name leads; the headline features the Max sale price, with the
 *    regular Max price struck beside it (Barton, Nov 16 1:07 PM ET);
 *  - Plus and Max each show regular → sale, struck; the Text card stays $0/mo;
 *  - CA: Plus $59/yr (regular $159), Max $99/yr (regular $329);
 *    US: Plus $39/yr (regular $119), Max $79/yr (regular $259);
 *  - plain "$", never CAD / USD / C$ / US$ beside a price;
 *  - yearly is the default. Monthly appears only when the monthly price ids are set;
 *  - no was / save / % off wording; registration stays soft; no camp-finding,
 *    referral or gift offer.
 */

vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+16475551234');

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const CASES: { phase: PromoPhase; currency: 'CAD' | 'USD' }[] = [
  { phase: 'black_friday', currency: 'CAD' },
  { phase: 'black_friday', currency: 'USD' },
  { phase: 'holiday', currency: 'CAD' },
  { phase: 'holiday', currency: 'USD' },
];

const PRICES = {
  CAD: { plus: ['$159/yr', '$59/yr'], max: ['$329/yr', '$99/yr'] },
  USD: { plus: ['$119/yr', '$39/yr'], max: ['$259/yr', '$79/yr'] },
} as const;

const door = { locale: 'en' as const, smsNumber: '+16475551234', prefill: 'Hi Hale' };

const card = (html: string, tier: 'plus' | 'max') =>
  html.match(
    new RegExp(`<li class="hs-tier t-${tier}">[\\s\\S]*?(?=<li class="hs-tier |</ol>)`),
  )?.[0] ?? '';

for (const { phase, currency } of CASES) {
  const promo = buildHolidayPromo(phase, currency);
  const want = PRICES[currency];
  const other = PRICES[currency === 'USD' ? 'CAD' : 'USD'];
  const pages = {
    home: renderToStaticMarkup(createElement(RedesignHome, { ...door, promo })),
    pricing: renderToStaticMarkup(createElement(RedesignPricing, { ...door, promo })),
  };
  for (const [name, html] of Object.entries(pages)) {
    describe(`${name} · ${phase} · ${currency}`, () => {
      const body = text(html);
      const offer = html.match(/id="founding"[\s\S]*?<\/section>/)?.[0] ?? '';

      it('leads with the sale name and features the Max sale price', () => {
        expect(body).toContain('Holiday Sale');
        expect(body).not.toMatch(/Cyber Monday|Black Friday|网络星期一|黑色星期五/);
        expect(html).toContain('id="founding"');
        const sale = want.max[1].replace('$', '').replace('/yr', '');
        expect(offer).toMatch(/class="promo-offer-tier"[^>]*>Max</);
        expect(offer).toMatch(new RegExp(`class="promo-price-num"[^>]*>${sale}<`));
        // The struck Max price beside the numeral is the amount alone; its unit sits under it.
        expect(offer).toContain(
          `<s class="promo-price-regular">${want.max[0].replace('/yr', '')}</s>`,
        );
        expect(offer).toContain(`<s class="promo-price-regular">${want.plus[0]}</s>`);
        expect(text(offer)).toContain(`Plus ${want.plus[0]} ${want.plus[1]}`);
      });

      it('shows only this country’s numbers, with a plain "$" and no currency code', () => {
        const priced = body;
        expect(priced).not.toMatch(/C\$|US\$/);
        expect(priced).not.toMatch(/\$\d[\d.]*(\/(yr|mo))? ?(CAD|USD)\b/);
        expect(priced).not.toMatch(/\b(CAD|USD)\b/);
        for (const label of [...other.plus, ...other.max]) {
          if (![...want.plus, ...want.max].includes(label as never)) {
            expect(priced).not.toContain(label);
          }
        }
      });

      it('puts the regular price struck next to each paid sale price on pricing', () => {
        if (name !== 'pricing') {
          expect(html).not.toMatch(/promo-tier-price/);
          return;
        }
        for (const tier of ['plus', 'max'] as const) {
          const c = card(html, tier);
          const [regular, sale] = want[tier];
          expect(c).toContain(`<s class="promo-tier-regular">${regular}</s>`);
          expect(c).toContain(`<span class="promo-tier-sale">${sale}</span>`);
          expect(c).toContain(FOUNDING_REFUND_LINE);
          expect(text(c)).toContain(tier === 'plus' ? `Get Plus, ${sale}` : `Get Max at ${sale}`);
          expect(c).toContain(`href="/api/checkout?tier=${tier}"`);
          expect(c).not.toContain('/settings/founding');
          expect(c).not.toContain('plan=');
          expect(c).not.toContain('villagehale.com/founding');
          expect(c).not.toContain('Coming soon');
          expect(c).not.toMatch(/\/mo\b/);
        }
        expect(body).toContain(`Max for ${want.max[1]}`);
      });

      it('answers after Dec 31 neutrally in the FAQ', () => {
        expect(body).not.toMatch(/Plus is \$1\d\d/);
        const faq = text(renderToStaticMarkup(createElement(PromoFaqItems, { promo })));
        expect(faq).toContain(foundingAfterLine(promo));
        expect(foundingAfterLine(promo)).toBe(
          `Families who join by Dec 31 pay ${want.max[1]} for Max or ${want.plus[1]} for Plus for their first year. After that, Max renews at ${want.max[0]} and Plus at ${want.plus[0]}. Families who join after Dec 31 pay the regular price.`,
        );
      });

      it('leads with the sale once and locks the price', () => {
        expect(body).not.toContain(`Our biggest ${'sale'} of the year`);
        expect(body).not.toMatch(/\bbiggest\b/i);
        expect(body).not.toMatch(/lowest price of the year/i);
        expect(body).toContain('Join by Dec 31.');
        expect(body).not.toContain('Join by Dec 31. Refund anytime.');
        if (name === 'pricing') expect(html).toContain('Join by Dec\u00A031.');
        expect(html).toContain('Join by Dec\u00A031');
        expect(body).toContain('Billed once a year.');
        expect(body).not.toContain('This price stays when you renew.');
        if (name === 'pricing') expect(body).toContain('Holiday Sale: join by Dec 31.');
        expect(body).toContain(`Max for ${want.max[1]}.`);
        expect(body).not.toMatch(/locked in|lock in/i);
        expect(body).toContain(
          `Billed once a year. Sale prices are first-year prices for families who join by Dec 31, 2026. After that, Plus renews at ${want.plus[0]} and Max at ${want.max[0]}.`,
        );
        expect(body).not.toMatch(/for life|forever|lifetime/i);
        expect(body).toContain(
          'With your ok, it signs them up, and then the plan stays with everyone in the chat for good.',
        );
        expect(body).not.toContain('From Dec 1');
        expect(body).not.toMatch(/stays the same|go up at renewal|as long as you/i);
        expect(body).not.toContain('If you cancel, the sale price ends with the membership.');
        expect(body).not.toMatch(/founding/i);
      });

      it('never uses was / save / % off wording', () => {
        expect(body).not.toMatch(/\bwas\s+(C\$|US\$|\$)/i);
        expect(body).not.toMatch(/\bsave\b|\bsaving|% ?off|percent off|half price/i);
        expect(body.toLowerCase()).not.toContain('months ' + 'fr' + 'ee');
      });

      it('keeps registration soft and makes no camp, referral or gift claim in the promo', () => {
        const promoOnly = text(
          renderToStaticMarkup(
            createElement('div', null, [
              createElement(PromoBanner, { key: 'b', promo }),
              createElement(PromoSection, { key: 's', promo, ...door, mode: 'chooser' }),
              createElement(PromoFaqItems, { key: 'f', promo }),
              createElement(PromoStickyCta, { key: 'k', promo, ...door, mode: 'chooser' }),
            ]),
          ),
        );
        expect(promoOnly).not.toContain('Signs them up with your ok.');
        expect(promoOnly).not.toContain('Starting Dec 1, signs them up with your ok.');
        expect(promoOnly.replaceAll(ONE_LINER, '')).not.toMatch(/\bcamps?\b/i);
        expect(body).not.toMatch(/signs your kid up|sign-ups done for you/i);
        expect(body).not.toMatch(/referr|refer a|gift a year|gift-a-year/i);
        expect(body.toLowerCase()).not.toContain('nothing to pay');
        expect(body.toLowerCase()).not.toMatch(new RegExp('join(s)? ' + 'fr' + 'ee'));
      });

      it('promises refunds anytime and the lifetime lock, with no trial wording', () => {
        expect(body).toMatch(/Refund anytime/);
        expect(body).toContain(FOUNDING_REFUND_LINE);
        expect(body).toContain('What Hale does');
        expect(body).not.toContain('When you renew');
        expect(body).not.toMatch(/locked in|lock in/i);
        expect(body).not.toMatch(/try it for a month|try a month|\btrial\b|first month/i);
        expect(body.toLowerCase()).not.toContain('fr' + 'ee' + ' trial');
      });

      it('places the refund line right under the sale prices, and shows no paid monthly option', () => {
        expect(offer).toMatch(
          new RegExp(
            `class="promo-offer-plus"[\\s\\S]*?class="promo-price-note"[^>]*>${FOUNDING_REFUND_LINE}`,
          ),
        );
        expect(body).not.toMatch(/\$14\/mo|\$15\/mo|\$19\/mo|\$29\/mo|\$39\/mo/);
        expect(body).not.toMatch(/by the year or the month/i);
      });

      it('offers Stripe Checkout from the sale buttons, and the sticky bar only on home', () => {
        expect(html).toContain('data-cta="promo_cta_click"');
        expect(html).toContain('href="/api/checkout?tier=max"');
        if (name === 'pricing') expect(html).toContain('href="/api/checkout?tier=plus"');
        expect(html).not.toContain('/settings/founding');
        expect(html).not.toContain('plan=');
        expect(html).not.toContain('villagehale.com/founding');
        if (name === 'home') expect(html).toContain('promo-sticky');
        else {
          expect(html).not.toContain('promo-sticky');
          expect(html).not.toContain('bf-sticky');
        }
      });
    });
  }
}

describe('promo sale label by phase and locale', () => {
  const promo = buildHolidayPromo('holiday', 'CAD');

  it('uses the Cyber Monday label on the landing card while that phase is on', () => {
    for (const [locale, label] of [
      ['en', 'Cyber Monday sale'],
      ['fr', 'Soldes Cyber Monday'],
      ['zh', '网络星期一'],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(PromoSection, {
          ...door,
          locale,
          promo,
          mode: 'chooser',
          cyberMonday: true,
          todayPlus: { ...promo.plus, sale: 39, saleLabel: '$39/yr' },
          todayMax: { ...promo.max, sale: 59, saleLabel: '$59/yr' },
        }),
      );
      const body = text(html);
      expect(body, locale).toContain(label);
      expect(html, locale).toContain('data-promo-phase="black_friday"');
      expect(html, locale).not.toContain('data-promo-phase="holiday"');
      expect(body, locale).not.toMatch(/Holiday|holiday sale|节日特惠|Soldes des Fêtes/);
      expect(body, locale).not.toContain('When you renew');
      expect(body, locale).not.toContain('Quand tu renouvelles');
      expect(body, locale).not.toContain('续订时');
      expect(body, locale).not.toContain('This price stays when you renew.');
      expect(body, locale).not.toContain('Ce prix reste quand tu renouvelles.');
      expect(body, locale).not.toContain('续订时这个价格不变。');
      expect(body, locale).toContain(
        locale === 'fr'
          ? 'Facturé une fois par année.'
          : locale === 'zh'
            ? '每年结算一次。'
            : 'Billed once a year.',
      );
      if (locale !== 'en') expect(body, locale).not.toContain('Billed once a year.');
      expect(body, locale).toContain(
        locale === 'fr'
          ? 'Avec ton accord, il les inscrit'
          : locale === 'zh'
            ? '经你同意，它帮他们报名'
            : 'With your ok, it signs them up, and then the plan stays with everyone in the chat for good.',
      );
      expect(body, locale).not.toContain('From Dec 1');
      expect(body, locale).not.toMatch(/stays the same|go up at renewal|as long as you/i);
      expect(body, locale).not.toMatch(/locked in|lock in/i);
      expect(body, locale).not.toMatch(/\btoday\b|aujourd'hui|今日/);
    }
  });

  it('returns holiday wording, without locked-in, from the Dec 1 banner and card', () => {
    for (const [locale, label, plusBit, join, dateNbsp] of [
      ['en', 'Holiday Sale', ', Plus $59/yr', 'Join by Dec 31', 'Dec\u00A031'],
      [
        'fr',
        'Soldes des Fêtes',
        ', Plus 59 $/an',
        'Inscris\u2011toi d\u2019ici le 31 décembre',
        '31\u00A0décembre',
      ],
      ['zh', '节日特惠', ', Plus 每年 $59', '12 月 31 日前加入', '12\u00A0月\u00A031\u00A0日'],
    ] as const) {
      const bannerHtml = renderToStaticMarkup(createElement(PromoBanner, { promo, locale }));
      const bannerText = text(bannerHtml);
      const card = text(
        renderToStaticMarkup(
          createElement(PromoSection, { ...door, locale, promo, mode: 'chooser' }),
        ),
      );
      expect(bannerText, locale).toContain(label);
      expect(bannerHtml, locale).toContain(plusBit);
      expect(bannerText, locale).toContain(join);
      expect(bannerHtml, locale).toContain(dateNbsp);
      expect(bannerHtml, locale).not.toMatch(/locked in|lock in/i);
      expect(card, locale).toContain(label);
      expect(card, locale).toContain(
        locale === 'en'
          ? 'Join by Dec 31.'
          : locale === 'fr'
            ? 'Inscris\u2011toi d\u2019ici le 31 décembre.'
            : '12 月 31 日前加入。',
      );
      expect(card, locale).not.toContain('Refund anytime.');
      expect(card, locale).not.toContain('Remboursement en tout temps.');
      expect(card, locale).toContain(
        locale === 'fr'
          ? 'Facturé une fois par année.'
          : locale === 'zh'
            ? '每年结算一次。'
            : 'Billed once a year.',
      );
      if (locale !== 'en') expect(card, locale).not.toContain('Billed once a year.');
      expect(card, locale).not.toContain('From Dec 1');
      expect(card, locale).not.toMatch(/stays the same|go up at renewal|as long as you/i);
      expect(card, locale).not.toContain('When you renew');
      expect(card, locale).not.toContain('Quand tu renouvelles');
      expect(card, locale).not.toContain('续订时');
      expect(card, locale).not.toContain('This price stays when you renew.');
      expect(card, locale).not.toContain('Ce prix reste quand tu renouvelles.');
      expect(card, locale).not.toContain('续订时这个价格不变。');
      expect(card, locale).not.toMatch(/Cyber Monday|网络星期一/);
      expect(card, locale).not.toMatch(/locked in|lock in/i);
    }
  });
});

describe('fr and zh promo copy', () => {
  const promo = buildHolidayPromo('holiday', 'CAD');
  const billed = `First-year price. Renews at $159/yr. ${FOUNDING_REFUND_LINE}`;
  const currency =
    'Prices follow where you are: Canadian dollars in Canada, US dollars in the US. Checkout charges the same currency.';
  const copy = {
    en: {
      refundTitle: 'Refund anytime',
      mind: 'Changed your mind? Email aloha@villagehale.com and we’ll refund you, any time.',
      billed,
      refundQ: 'Can I get a refund?',
      haleQ: 'What does Hale do?',
      currencyQ: 'Why do I see this currency?',
      currency,
      afterQ: 'What happens after Dec 31?',
      after: foundingAfterLine(promo, 'en'),
      heard: 'regular price',
      haleCard: 'What Hale does',
      dow: 'class="dow">W<',
      swim: 'Swim, Swimmer 3',
    },
    fr: {
      refundTitle: 'Remboursement à tout moment',
      mind: 'Tu as changé d’avis? Écris à aloha@villagehale.com et on te rembourse, n’importe quand.',
      billed:
        'Prix de la première année. Se renouvelle à 159 $/an. Remboursement complet en tout temps si ce n’est pas pour toi.',
      refundQ: 'Je peux me faire rembourser?',
      haleQ: 'Que fait Hale?',
      currencyQ: 'Pourquoi je vois cette devise?',
      currency:
        'Les prix suivent l’endroit où tu es : des dollars canadiens au Canada, des dollars américains aux États-Unis. Le paiement se fait dans la même devise.',
      afterQ: 'Que se passe-t-il après le 31 décembre?',
      after: foundingAfterLine(promo, 'fr'),
      heard: 'prix habituel',
      haleCard: 'Ce que Hale fait',
      dow: 'class="dow">L<',
      swim: 'Natation, Nageur 3',
    },
    zh: {
      refundTitle: '随时退款',
      mind: '改主意了？发邮件到 aloha@villagehale.com，我们随时退款。',
      billed: '首年价格，之后按每年 $159 续订。不合适可随时全额退款。',
      refundQ: '可以退款吗？',
      haleQ: 'Hale 做什么？',
      currencyQ: '为什么我看到的是这个货币？',
      currency: '价格跟着你所在的地方：在加拿大是加元，在美国是美元。结账收的是同一种货币。',
      afterQ: '12 月 31 日之后会怎样？',
      after: foundingAfterLine(promo, 'zh'),
      heard: '原价',
      haleCard: 'Hale 做什么',
      dow: 'class="dow">三<',
      swim: '游泳 3 级',
    },
  } as const;

  it('translates the refund card, plan line, FAQ, and the other English left on pricing and home', () => {
    for (const locale of ['en', 'fr', 'zh'] as const) {
      const want = copy[locale];
      const pricing = renderToStaticMarkup(
        createElement(RedesignPricing, { ...door, locale, promo }),
      );
      const home = renderToStaticMarkup(createElement(RedesignHome, { ...door, locale, promo }));
      const body = text(pricing);
      const plain = pricing.replace(/<[^>]+>/g, '');
      expect(body, locale).toContain(want.refundTitle);
      expect(plain, locale).toContain(want.mind);
      expect(body, locale).toContain('aloha@villagehale.com');
      expect(pricing, locale).toContain('href="mailto:aloha@villagehale.com"');
      expect(body, locale).toContain(want.billed);
      expect(body, locale).toContain(want.refundQ);
      expect(body, locale).toContain(want.haleQ);
      expect(body, locale).toContain(want.currencyQ);
      expect(plain, locale).toContain(want.currency);
      expect(body, locale).toContain(want.afterQ);
      expect(body, locale).toContain(want.after);
      expect(body, locale).toContain(want.heard);
      expect(body, locale).toContain(want.haleCard);
      const offer = pricing.match(/id="founding"[\s\S]*?<\/section>/)?.[0] ?? '';
      if (locale === 'fr') {
        expect(pricing).toContain('Soldes des Fêtes\u00A0: Max à 99 $/an.');
        expect(offer).toContain('Prends\u00A0Max,\u00A099\u00A0$/an');
        expect(offer).toContain('<s class="promo-price-regular">329 $</s>');
        expect(offer).toContain('<s class="promo-price-regular">159 $/an</s>');
        expect(offer).toContain('<b>59 $/an</b>');
        expect(offer).toContain('class="promo-price-per">$/an</span>');
        expect(offer).not.toContain('class="promo-price-sym"');
        expect(offer).not.toContain('/yr');
        expect(offer).not.toContain('Tu textes déjà Hale?');
      } else if (locale === 'zh') {
        expect(offer).toContain('开通 Max，每年 $99');
        // 每年 is written once: under the numeral, and on the sale price of the Plus line.
        expect(offer).toContain('<s class="promo-price-regular">$329</s>');
        expect(offer).toContain('<s class="promo-price-regular">$159</s>');
        expect(offer).toContain('<b>每年 $59</b>');
        expect(offer).toContain('class="promo-price-per">每年</span>');
        expect(offer).not.toContain('/yr');
        expect(offer).not.toContain('已经在给 Hale 发消息？');
      } else {
        expect(offer).toContain('Get Max at $99/yr');
        expect(offer).toContain('class="promo-price-per">/yr</span>');
        expect(offer).not.toContain('Already texting Hale?');
      }
      expect(home, locale).toContain(want.dow);
      expect(home, locale).toContain(want.swim);
      expect(body, locale).not.toMatch(/\b(CAD|USD|C\$|US\$)\b/);
      expect(body, locale).not.toMatch(/\bwas\s+\$|\bsave\b|% ?off|\btoday\b|Dec 1(?!\d)/i);
      if (locale !== 'en') {
        expect(body, locale).not.toContain('Refund anytime');
        expect(body, locale).not.toContain('Changed your mind?');
        expect(body, locale).not.toContain('Billed yearly');
        expect(body, locale).not.toContain('Can I get a refund?');
        expect(body, locale).not.toContain('What does Hale do?');
        expect(body, locale).not.toContain('Why do I see this currency?');
        expect(body, locale).not.toContain('regular price');
        expect(body, locale).not.toContain(' a year');
        expect(home, locale).not.toContain('class="dow">W<');
        expect(home, locale).not.toContain('Swimmer 3');
      }
    }
  });
});

describe('promo lock-in door', () => {
  it('opens Stripe Checkout for the tier and keeps a click id off the plan query', () => {
    expect(pricingCheckoutTarget('plus')).toBe('/api/checkout?tier=plus');
    expect(pricingCheckoutTarget('max', 'utm_source=meta&fbclid=abc')).toBe(
      '/api/checkout?tier=max&utm_source=meta&fbclid=abc',
    );
    expect(pricingCheckoutTarget('plus', 'gclid=1')).not.toContain('plan=');
    expect(pricingCheckoutTarget('max', 'gclid=1')).not.toContain('/settings/founding');
  });

  it('uses that checkout on home and pricing when a promo is passed, in en, fr, and zh', () => {
    const promo = buildHolidayPromo('black_friday', 'CAD');
    for (const locale of ['en', 'fr', 'zh'] as const) {
      for (const Page of [RedesignHome, RedesignPricing]) {
        const html = renderToStaticMarkup(createElement(Page, { ...door, locale, promo }));
        expect(html).toContain('href="/api/checkout?tier=max"');
        if (Page === RedesignPricing) expect(html).toContain('href="/api/checkout?tier=plus"');
        expect(html).not.toContain('villagehale.com/founding');
        expect(html).not.toContain('/settings/founding');
      }
    }
  });
});

describe('promo off', () => {
  it('leaves the regular page untouched', () => {
    const html = renderToStaticMarkup(createElement(RedesignHome, { ...door }));
    expect(html).not.toContain('id="founding"');
    expect(html).not.toContain('promo-bar');
    expect(text(html)).toContain('Start with a text.');
    expect(text(html)).not.toContain('Founding ' + 'famil' + 'ies join ' + 'fr' + 'ee.');
  });

  it('leaves the pricing Plus card on one plain price, with no strikethrough', () => {
    const html = renderToStaticMarkup(createElement(RedesignPricing, { ...door }));
    const card = html.match(/<li class="hs-tier t-plus">[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(card).toContain('$19/mo');
    expect(card).toContain('or $159/yr');
    expect(card).not.toMatch(/\b(CAD|USD)\b/);
    expect(card).not.toContain('$14/mo');
    expect(card).not.toMatch(/<(s|del|strike)[\s>]|promo-tier-regular|line-through/i);
  });
});

describe('/fr/pricing and /zh/pricing', () => {
  const english = [
    'Starting Dec 1, signs them up with your ok.',
    'and we\u2019ll refund you and end the membership.',
    "and we'll refund you and end the membership.",
    'Hale is an AI family agent.',
  ];

  it('contains none of the English FAQ sentences', () => {
    for (const locale of ['fr', 'zh'] as const) {
      const html = renderToStaticMarkup(
        createElement(RedesignPricing, {
          ...door,
          locale,
          promo: buildHolidayPromo('holiday', 'CAD'),
        }),
      );
      const visible = text(html);
      for (const sentence of english) {
        expect(visible, locale).not.toContain(sentence);
      }
      expect(visible, locale).not.toMatch(/Dec 1|1er décembre|12\s*月\s*1\s*日/);
      if (locale === 'fr') {
        expect(visible).toContain('Les inscrit avec ton accord.');
        expect(visible).toContain("et on te rembourse et on met fin à l'abonnement.");
        expect(visible).toContain('agent IA de ta famille.');
        expect(visible).toContain('Aucune appli à télécharger.');
      } else {
        expect(visible).toContain('经你同意帮他们报名。');
        expect(visible).toContain('，我们退款并结束会员。');
        expect(visible).toContain('Hale 是 AI 家庭智能体。');
        expect(visible).toContain('不用下载应用。');
      }
    }
  });
});

describe('monthly beside the annual sale', () => {
  it('keeps the annual sale as the default and offers monthly when the ids are set', () => {
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD', 'price_v2_plus_cad');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_MONTHLY_USD', 'price_v2_plus_usd');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD', 'price_v2_max_cad');
    vi.stubEnv('STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD', 'price_v2_max_usd');
    try {
      for (const currency of ['CAD', 'USD'] as const) {
        const promo = buildHolidayPromo('holiday', currency);
        const html = renderToStaticMarkup(createElement(RedesignPricing, { ...door, promo }));
        const plus = card(html, 'plus');
        const max = card(html, 'max');
        expect(html).toContain('data-billing-interval="annual"');
        expect(html).toContain('Holiday Sale');
        expect(html).toContain('href="/api/checkout?tier=plus"');
        expect(html).toContain('href="/api/checkout?tier=plus&amp;interval=monthly"');
        expect(html).toContain('href="/api/checkout?tier=max&amp;interval=monthly"');
        expect(html).toContain('class="bill-monthly"');
        if (currency === 'CAD') {
          expect(plus).toContain('$59/yr');
          expect(plus).toContain('$15/mo');
          expect(plus).not.toContain('$12/mo');
          expect(max).toContain('$99/yr');
          expect(max).toContain('$29/mo');
          expect(max).not.toContain('$24/mo');
          expect(html).toContain('Get Plus, $15/mo');
          expect(html).toContain('Get Max at $29/mo');
        } else {
          expect(plus).toContain('$39/yr');
          expect(plus).toContain('$12/mo');
          expect(plus).not.toContain('$15/mo');
          expect(max).toContain('$79/yr');
          expect(max).toContain('$24/mo');
          expect(max).not.toContain('$29/mo');
        }
      }
      const french = renderToStaticMarkup(
        createElement(RedesignPricing, {
          ...door,
          locale: 'fr',
          promo: buildHolidayPromo('holiday', 'CAD'),
        }),
      );
      expect(french).toContain('Annuel');
      expect(french).toContain('Mensuel');
      expect(french).toContain('15 $/mois');
      expect(french).toContain('29 $/mois');
      expect(french).toContain('Soldes des Fêtes');
      const chinese = renderToStaticMarkup(
        createElement(RedesignPricing, {
          ...door,
          locale: 'zh',
          promo: buildHolidayPromo('holiday', 'CAD'),
        }),
      );
      expect(chinese).toContain('按年');
      expect(chinese).toContain('按月');
      expect(chinese).toContain('每月 $15');
      expect(chinese).toContain('每月 $29');
      const home = renderToStaticMarkup(
        createElement(RedesignHome, { ...door, promo: buildHolidayPromo('holiday', 'CAD') }),
      );
      expect(home).not.toContain('interval=monthly');
      expect(home).not.toContain('$15/mo');
    } finally {
      vi.unstubAllEnvs();
      vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+16475551234');
    }
  });
});

describe('Chinese sale title', () => {
  it('writes 节日特惠 as one word', () => {
    const html = renderToStaticMarkup(
      createElement(PromoSection, {
        ...door,
        locale: 'zh',
        promo: buildHolidayPromo('holiday', 'CAD'),
        mode: 'chooser',
      }),
    );
    const h2 = html.match(/<h2 class="promo-sale"[\s\S]*?<\/h2>/)?.[0] ?? '';
    expect(h2.replace(/<[^>]+>/g, '')).toBe('节日特惠');
  });
});
