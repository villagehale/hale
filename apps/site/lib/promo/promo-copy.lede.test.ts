import { describe, expect, it } from 'vitest';
import {
  ZH_PRICING_LEDE_JOIN,
  holidayPricingLede,
  splitZhPricingLedeJoin,
} from './promo-copy';

describe('the zh /pricing hero join phrase', () => {
  it('is the same words, split out so the page can keep them on one line', () => {
    const lede = holidayPricingLede('zh', '$59/yr', '$99/yr');
    expect(lede).toBe(
      'Plus 每年 $59，Max 每年 $99。12\u00A0月\u00A031\u00A0日前加入。不合适可随时全额退款。',
    );
    expect(splitZhPricingLedeJoin(lede)).toEqual({
      before: 'Plus 每年 $59，Max 每年 $99。',
      phrase: ZH_PRICING_LEDE_JOIN,
      after: '。不合适可随时全额退款。',
    });
  });

  it('is not applied to English or French', () => {
    expect(splitZhPricingLedeJoin(holidayPricingLede('en', '$59/yr', '$99/yr'))).toBeNull();
    expect(splitZhPricingLedeJoin(holidayPricingLede('fr', '$59/yr', '$99/yr'))).toBeNull();
  });
});
