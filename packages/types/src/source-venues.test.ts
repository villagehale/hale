import { describe, expect, it } from 'vitest';
import { SOURCE_VENUES, isPartnerSourceCode } from './source-venues';

describe('isPartnerSourceCode', () => {
  it('is the registry keys that name no place and no poster', () => {
    expect(Object.keys(SOURCE_VENUES).filter((code) => isPartnerSourceCode(code))).toEqual([
      'eemf',
      'nicole',
      'internal',
      'familyfun',
      'cr02',
    ]);
  });

  it('does not treat a poster, a venue, or a shouted spelling as a partner code', () => {
    expect(isPartnerSourceCode('earlyon-richmondhill')).toBe(false);
    expect(isPartnerSourceCode('ossington')).toBe(false);
    expect(isPartnerSourceCode('CR02')).toBe(false);
    expect(isPartnerSourceCode('cr02')).toBe(true);
    expect(isPartnerSourceCode('constructor')).toBe(false);
    expect(isPartnerSourceCode('__proto__')).toBe(false);
    expect(isPartnerSourceCode('toString')).toBe(false);
  });
});
