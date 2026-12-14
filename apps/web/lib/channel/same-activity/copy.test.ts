import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  deliverSameActivityReply,
  renderSameActivityReply,
  sameActivityCopyMayLeave,
  sameActivityDeclineToOtherSide,
} from './copy';

const DIR = fileURLToPath(new URL('.', import.meta.url));

describe('same-activity copy', () => {
  it('asks the model for the line, and holds a confirmation that names nobody', async () => {
    const offer = await renderSameActivityReply('not_opted_in', {
      activity: 'swim',
      language: 'en',
    });
    expect(offer.text).toContain('swim');
    expect(offer.mayLeave).toBe(true);
    expect(offer.text).not.toContain('Sam');
    const unread = await renderSameActivityReply('unread', {
      activity: 'swim',
      language: 'fr',
      firstName: 'Sam',
    });
    expect(unread.text).toContain('swim');
    expect(unread.text).not.toContain('Sam');
    expect((await renderSameActivityReply('waiting', { language: 'en' })).text).toBe(
      'Asked. Nothing to do for now.',
    );
    expect(
      (await renderSameActivityReply('waiting', { language: 'fr', firstName: 'Sam' })).text,
    ).not.toContain('Sam');
    const confirmation = await renderSameActivityReply('mutual', {
      language: 'en',
      firstName: 'Sam Lee',
    });
    expect(confirmation.text).toContain('Sam');
    expect(confirmation.mayLeave).toBe(true);
    expect(
      (await renderSameActivityReply('mutual', { language: 'fr', firstName: 'Sam' })).text,
    ).toContain('Sam');
    expect((await renderSameActivityReply('mutual', { language: 'en' })).mayLeave).toBe(false);
    expect(sameActivityCopyMayLeave('Both households said yes.')).toBe(true);
    expect(sameActivityCopyMayLeave('Asked.\nSay stop')).toBe(false);
    expect(deliverSameActivityReply(confirmation.text)).toEqual({
      sent: false,
      skipped: 'not_configured',
    });
    expect(sameActivityDeclineToOtherSide()).toEqual({ sent: false, skipped: 'decline' });
  });

  it('holds no locked en/fr sentence, and does not wire a send', () => {
    const source = readFileSync(new URL('./copy.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('SAME_ACTIVITY_OFFER');
    expect(source).not.toContain('Une autre famille');
    const files = readdirSync(DIR).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    expect(files).toContain('offer.ts');
    expect(files).toContain('store.ts');
    expect(files).not.toContain('placeholders.ts');
    for (const name of files) {
      const file = readFileSync(`${DIR}${name}`, 'utf8');
      expect(file, name).not.toMatch(
        /twilio|sendSms|withOptOut|activity_bookings|activityBookings/,
      );
      expect(file, name).not.toMatch(/schema\.children|schema\.families/);
    }
  });
});
