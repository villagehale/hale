import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@hale/db';
import type { postOpsSlack } from '~/lib/monitoring/ops-slack';
import {
  hstTime,
  newFamilyAlertLine,
  partnerSource,
  sendNewFamilyAlert,
} from './new-family-alert';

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

function familyDb(row: { city: string | null; areaCoarse: string | null; stage: string | null }) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [row],
        }),
      }),
    }),
  } as unknown as Database;
}

describe('new family alert delivery', () => {
  it('posts the ops line to Slack and does not text a parent thread', async () => {
    const postSlack = vi.fn<typeof postOpsSlack>(async () => 'sent');
    const result = await sendNewFamilyAlert(
      familyDb({ city: 'Toronto', areaCoarse: null, stage: 'sms_intake' }),
      {
        familyId: 'fam-new',
        sourceCode: null,
        now: new Date('2026-12-25T22:58:00.000Z'),
      },
      { postSlack },
      { deliver: true },
    );
    expect(result).toEqual({ slack: 'posted' });
    expect(postSlack).toHaveBeenCalledTimes(1);
    expect(postSlack.mock.calls[0]?.[0]).toBe(
      'New family: Dec 25, 12:58 PM HST · Toronto · direct · sms_intake',
    );
  });
});
