import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHolidayPromo } from '~/lib/promo/holiday';
import {
  PAID_PLANS_LINE,
  TEXTING_COST_ANSWER,
  maxAnnualLabel,
  orAnnualLabel,
  paidPlansCostAnswer,
  familyYearlyAnswer,
  paidPlansYearlyAnswer,
  plusCloseSentence,
  plusMonthlyLabel,
  plusPriceSentence,
  plusPriceStartSentence,
} from './plain-price';

const CURRENCY_LABEL = /\b(CAD|USD|C\$|US\$)\b/;

describe('plain list price copy', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('uses the visitor row and a plain dollar sign', () => {
    expect(plusMonthlyLabel('CAD')).toBe('$19/mo');
    expect(orAnnualLabel('CAD')).toBe('or $159/yr');
    expect(maxAnnualLabel('CAD')).toBe('$329/yr');
    expect(plusMonthlyLabel('USD')).toBe('$14/mo');
    expect(orAnnualLabel('USD')).toBe('or $119/yr');
    expect(maxAnnualLabel('USD')).toBe('$259/yr');
  });

  it('states Plus and Max, and the refund line, without a currency name', () => {
    expect(PAID_PLANS_LINE).toContain('Paid plans are Plus and Max.');
    expect(PAID_PLANS_LINE).toContain('Full refund anytime if it’s not for you.');
    expect(TEXTING_COST_ANSWER).toBe(PAID_PLANS_LINE);
    expect(plusPriceSentence('USD')).toBe('Plus is $14/mo or $119/yr.');
    expect(plusPriceStartSentence('CAD')).toBe('Plus is $19/mo or $159/yr. Text Hale to start.');
    expect(plusCloseSentence('USD')).toBe(
      'Plus is $14/mo or $119/yr. Full refund anytime if it’s not for you.',
    );
    expect(paidPlansCostAnswer('CAD')).toBe(
      'Plus is $19/mo or $159/yr, and Max is $329/yr. Full refund anytime if it’s not for you.',
    );
    expect(paidPlansCostAnswer('USD')).toBe(
      'Plus is $14/mo or $119/yr, and Max is $259/yr. Full refund anytime if it’s not for you.',
    );
    expect(paidPlansCostAnswer('CAD')).not.toContain('Paid plans are Plus and Max.');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
    expect(paidPlansYearlyAnswer('CAD')).toBe(
      'Plus is $159/yr, and Max is $329/yr. Full refund anytime if it’s not for you.',
    );
    expect(
      familyYearlyAnswer('CAD'),
    ).toBe('Family is $129/yr. Full refund anytime if it’s not for you.');
    expect(paidPlansYearlyAnswer('USD')).toBe(
      'Plus is $119/yr, and Max is $259/yr. Full refund anytime if it’s not for you.',
    );
    const usdSale = buildHolidayPromo('holiday', 'USD');
    const cadSale = buildHolidayPromo('holiday', 'CAD');
    expect(paidPlansYearlyAnswer('USD', usdSale)).toBe(
      `Plus is ${usdSale.plus.saleLabel}, and Max is ${usdSale.max.saleLabel}. Full refund anytime if it’s not for you.`,
    );
    expect(paidPlansYearlyAnswer('CAD', cadSale)).toBe(
      `Plus is ${cadSale.plus.saleLabel}, and Max is ${cadSale.max.saleLabel}. Full refund anytime if it’s not for you.`,
    );
    expect(paidPlansYearlyAnswer('CAD', usdSale)).toBe(paidPlansYearlyAnswer('CAD'));
    for (const line of [
      paidPlansYearlyAnswer('CAD'),
      paidPlansYearlyAnswer('USD'),
      paidPlansYearlyAnswer('CAD', cadSale),
      paidPlansYearlyAnswer('USD', usdSale),
    ]) {
      expect(line).not.toMatch(/\/mo/);
      expect(line).not.toMatch(CURRENCY_LABEL);
    }
    for (const line of [
      PAID_PLANS_LINE,
      TEXTING_COST_ANSWER,
      plusPriceSentence('CAD'),
      plusPriceSentence('USD'),
      paidPlansCostAnswer('CAD'),
      paidPlansCostAnswer('USD'),
    ]) {
      expect(line).not.toMatch(CURRENCY_LABEL);
      expect(line).not.toMatch(/was |save |% off|until paid plans/i);
    }
  });
});
