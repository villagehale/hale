import { describe, expect, it } from 'vitest';
import { hstTime, newFamilyAlertLine, partnerSource } from './new-family-alert';

describe('new family alert line (NHOE-158)', () => {
  it('is one line: time HST, city, partner source, onboarding stage', () => {
    const at = new Date('2026-12-14T04:02:00.000Z'); // Dec 13, 6:02 PM HST
    expect(hstTime(at)).toBe('Dec 13, 6:02 PM HST');
    expect(
      newFamilyAlertLine({ at, city: 'Toronto', sourceCode: 'eemf', stage: 'sms_intake' }),
    ).toBe('New family: Dec 13, 6:02 PM HST · Toronto · eemf · sms_intake');
    expect(newFamilyAlertLine({ at, city: null, sourceCode: null, stage: 'sms_intake' })).toBe(
      'New family: Dec 13, 6:02 PM HST · city unknown · direct · sms_intake',
    );
  });

  it('maps partner sources', () => {
    expect(partnerSource('EEMF')).toBe('eemf');
    expect(partnerSource('familyfun')).toBe('familyfun');
    expect(partnerSource(undefined)).toBe('direct');
  });
});
