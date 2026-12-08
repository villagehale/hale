import { describe, expect, it } from 'vitest';
import {
  ZH_PRICING_LEDE_JOIN,
  firstYearTierLine,
  holidayPricingLede,
  promoAfterDec31,
  promoFinePrint,
  splitZhPricingLedeJoin,
} from './promo-copy';

describe('the zh /pricing hero join phrase', () => {
  it('is the same words, split out so the page can keep them on one line', () => {
    const lede = holidayPricingLede('zh', '$59/yr', '$99/yr', '$159/yr', '$329/yr');
    expect(lede).toBe(
      '首年 Plus 每年 $59，Max 每年 $99，之后按常规价格续订：Plus 每年 $159，Max 每年 $329。12\u00A0月\u00A031\u00A0日前加入。不合适可随时全额退款。',
    );
    expect(splitZhPricingLedeJoin(lede)).toEqual({
      before:
        '首年 Plus 每年 $59，Max 每年 $99，之后按常规价格续订：Plus 每年 $159，Max 每年 $329。',
      phrase: ZH_PRICING_LEDE_JOIN,
      after: '。不合适可随时全额退款。',
    });
  });

  it('is not applied to English or French', () => {
    expect(
      splitZhPricingLedeJoin(holidayPricingLede('en', '$59/yr', '$99/yr', '$159/yr', '$329/yr')),
    ).toBeNull();
    expect(
      splitZhPricingLedeJoin(holidayPricingLede('fr', '$59/yr', '$99/yr', '$159/yr', '$329/yr')),
    ).toBeNull();
  });
});

describe('first-year wording (Barton, 2026-12-01 2:53 PM ET)', () => {
  it('says the sale price is for the first year and names the regular renewal price', () => {
    expect(holidayPricingLede('en', '$39/yr', '$79/yr', '$119/yr', '$259/yr')).toBe(
      'Plus is $39/yr and Max is $79/yr for the first year, then they renew at the regular price: $119/yr and $259/yr. Join by Dec\u00A031. Full refund anytime if it’s not for you.',
    );
    expect(holidayPricingLede('fr', '$59/yr', '$99/yr', '$159/yr', '$329/yr')).toBe(
      'Plus coûte 59 $/an et Max coûte 99 $/an la première année, puis ils se renouvellent au prix habituel\u00A0: 159 $/an et 329 $/an. Inscris\u2011toi d\u2019ici le 31\u00A0décembre. Remboursement complet en tout temps si ce n\u2019est pas pour toi.',
    );
    expect(firstYearTierLine('en', '$159/yr')).toBe(
      'First-year price. Renews at $159/yr. Full refund anytime if it’s not for you.',
    );
    expect(firstYearTierLine('fr', '$329/yr')).toBe(
      'Prix de la première année. Se renouvelle à 329 $/an. Remboursement complet en tout temps si ce n’est pas pour toi.',
    );
    expect(firstYearTierLine('zh', '$119/yr')).toBe(
      '首年价格，之后按每年 $119 续订。不合适可随时全额退款。',
    );
    expect(promoFinePrint('en', false, { plusLabel: '$159/yr', maxLabel: '$329/yr' })).toBe(
      'Billed once a year. Sale prices are first-year prices for families who join by Dec 31, 2026. After that, Plus renews at $159/yr and Max at $329/yr.',
    );
    expect(promoAfterDec31('zh', '$99/yr', '$59/yr', '$329/yr', '$159/yr')).toBe(
      '12 月 31 日前加入的家庭，首年 Max 付 每年 $99，Plus 付 每年 $59。之后 Max 按每年 $329 续订，Plus 按每年 $159 续订。之后加入的家庭付常规价格。',
    );
  });

  it('never promises the sale price for life, and keeps to the copy rules', () => {
    const all = (['en', 'fr', 'zh'] as const).flatMap((locale) => [
      holidayPricingLede(locale, '$59/yr', '$99/yr', '$159/yr', '$329/yr'),
      firstYearTierLine(locale, '$159/yr'),
      promoFinePrint(locale, false, { plusLabel: '$159/yr', maxLabel: '$329/yr' }),
      promoAfterDec31(locale, '$99/yr', '$59/yr', '$329/yr', '$159/yr'),
    ]);
    for (const line of all) {
      expect(line).not.toMatch(
        /for life|forever|lifetime|locked|à vie|pour toujours|终身|永久|锁定/i,
      );
      expect(line).not.toMatch(/\b(CAD|USD)\b|C\$|US\$/);
      expect(line).not.toMatch(/\b(was|save|today)\b|% off|aujourd|今天/i);
    }
  });
});
