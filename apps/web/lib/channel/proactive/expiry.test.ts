import { describe, expect, it } from 'vitest';
import { findWorthlessAfter } from '~/lib/channel/activity/deliver';
import { askableUntil } from '~/lib/channel/followup/run';
import { emailNewsWorthlessAfter } from '~/lib/integrations/email-alert';

const pick = (eventDate?: string) =>
  ({ name: 'x', why: 'y', when: null, url: null, eventDate }) as never;

describe('queued proactive items carry an expiry from their own dates', () => {
  it('a dated find stops a day after its last pick', () => {
    const readAt = new Date('2026-11-19T15:00:00Z');
    expect(findWorthlessAfter([pick('2026-11-22'), pick('2026-11-20')], readAt)).toEqual(
      new Date('2026-11-24T00:00:00Z'),
    );
  });

  it('a find with an undated pick is live for a day after the page was read', () => {
    const readAt = new Date('2026-11-19T15:00:00Z');
    expect(findWorthlessAfter([pick('2026-11-22'), pick()], readAt)).toEqual(
      new Date('2026-11-20T15:00:00Z'),
    );
    expect(findWorthlessAfter([pick('next Saturday')], readAt)).toEqual(
      new Date('2026-11-20T15:00:00Z'),
    );
  });

  it('an email with no event time is stale by the second local morning after it came', () => {
    const at = emailNewsWorthlessAfter(new Date('2026-11-26T14:00:00Z'), 'America/Toronto');
    expect(at.getTime()).toBeGreaterThan(new Date('2026-11-27T12:00:00Z').getTime());
    expect(at.getTime()).toBeLessThanOrEqual(new Date('2026-11-28T16:00:00Z').getTime());
  });

  it('a follow-up is askable until its own window closes', () => {
    expect(askableUntil(new Date('2026-11-20T00:00:00Z'), 4)).toEqual(
      new Date('2026-11-24T00:00:00Z'),
    );
  });
});
