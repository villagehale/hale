import { afterEach, describe, expect, it, vi } from 'vitest';
import { familyScopeContinues } from '~/lib/integrations/email-alert';
import type { GoogleFetch } from '~/lib/integrations/sync';
import {
  BOOKING_CHILD_SIGNAL,
  DIGEST_DATE_SIGNAL,
  FAMILY_SCREEN_CHILDREN,
  FAMILY_SCREEN_FIXTURES,
  FAMILY_SCREEN_LOOKALIKES,
  FAMILY_SCREEN_MUST_ALERT,
  SCHOOL_CAMP_SIGNAL,
  WAITLIST_PARTY_SIGNAL,
} from './family-screen-fixtures';
import {
  SCREEN_MAIL_BODY_CAP,
  readGmailScreen,
  resetScreenMailPace,
  screenMailText,
} from './screen-mail';

/** The window the old screen kept: subject and snippet joined, then cut. */
const OLD_SNIPPET_CAP = 500;

function b64url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function plainFetch(text: string, from?: string): GoogleFetch {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      snippet: 'this snippet must not be the title',
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'Subject', value: 'Subject must not be the title' },
          ...(from ? [{ name: 'From', value: from }] : []),
        ],
        body: { data: b64url(text) },
      },
    }),
  }) as unknown as GoogleFetch;
}

afterEach(() => {
  resetScreenMailPace();
  vi.useRealTimers();
});

describe('screenMailText', () => {
  it('keeps the head through 8,000 characters and drops the tail', () => {
    const tail = 'TAIL-MARKER-PAST-CAP';
    const text = screenMailText(`${'a'.repeat(SCREEN_MAIL_BODY_CAP)}${tail}`);
    expect(text).toHaveLength(SCREEN_MAIL_BODY_CAP);
    expect(text).not.toContain(tail);
    expect(text.startsWith('a')).toBe(true);
  });

  it('decodes HTML entities and strips zero-width padding', () => {
    expect(screenMailText('It&#39;s Brindlekeep')).toBe("It's Brindlekeep");
    expect(screenMailText('a&#8203;b')).toBe('ab');
    expect(screenMailText('bramble\u200b note\uFEFF')).toBe('bramble note');
    expect(screenMailText('hello&nbsp;there')).toBe('hello there');
    expect(screenMailText('caf&eacute;')).toBe('café');
  });
});

describe('family screen fixtures', () => {
  it('puts each must-alert signal in the body, past the old snippet window', () => {
    for (const fixture of FAMILY_SCREEN_MUST_ALERT) {
      const text = screenMailText(fixture.body);
      const signal = fixture.signal ?? '';
      expect(signal.length).toBeGreaterThan(0);
      expect(text).toContain(signal);
      expect(text.indexOf(signal)).toBeGreaterThan(OLD_SNIPPET_CAP);
      expect(text.indexOf(signal)).toBeLessThan(SCREEN_MAIL_BODY_CAP);
      expect(fixture.signalIndex).toBe(text.indexOf(signal));
      const old = [fixture.subject, fixture.snippet]
        .filter(Boolean)
        .join(' ')
        .slice(0, OLD_SNIPPET_CAP);
      expect(old).not.toContain(signal);
      expect(fixture.subject).not.toContain(signal);
      expect(fixture.snippet).not.toContain(signal);
      expect(text.startsWith(fixture.subject)).toBe(false);
    }
    const booking = FAMILY_SCREEN_MUST_ALERT.find((fixture) => fixture.id === 'booking-infant');
    expect(screenMailText(booking?.body ?? '').indexOf('enfant')).toBeGreaterThan(OLD_SNIPPET_CAP);
    const waitlist = FAMILY_SCREEN_MUST_ALERT.find((fixture) => fixture.id === 'waitlist-toddler');
    expect(waitlist?.body.indexOf('>')).toBeGreaterThan(OLD_SNIPPET_CAP);
    expect(DIGEST_DATE_SIGNAL.startsWith('Checkout')).toBe(true);
    expect(WAITLIST_PARTY_SIGNAL).toBe('2 adults and a toddler');
    expect(BOOKING_CHILD_SIGNAL).toBe('1 infant');
    const digest = FAMILY_SCREEN_MUST_ALERT.find(
      (fixture) => fixture.id === 'digest-date-correction',
    );
    const quoted = FAMILY_SCREEN_MUST_ALERT.find((fixture) => fixture.id === 'waitlist-toddler');
    const school = FAMILY_SCREEN_MUST_ALERT.find((fixture) => fixture.id === 'school-camp-notice');
    expect(digest?.signalIndex).toBeGreaterThanOrEqual(1900);
    expect(digest?.signalIndex).toBeLessThan(2200);
    expect(quoted?.signalIndex).toBeGreaterThanOrEqual(2900);
    expect(quoted?.signalIndex).toBeLessThan(3200);
    expect(school?.signal).toBe(SCHOOL_CAMP_SIGNAL);
    expect(school?.signalIndex).toBeGreaterThan(OLD_SNIPPET_CAP);
    expect(school?.subject).toBe('A note from the office');
    expect(FAMILY_SCREEN_CHILDREN.map((child) => child.name)).toEqual(['Bram', 'Poe']);
    const copied = ['January 17', 'January 2', 'villa', 'Wren', 'Theo', 'Northwind'];
    for (const fixture of FAMILY_SCREEN_FIXTURES) {
      const blob = `${fixture.subject}\n${fixture.body}\n${fixture.sender}`;
      for (const word of copied) expect(blob).not.toContain(word);
    }
  });

  it('does not alert the three lookalikes on adult or on unsure', () => {
    expect(FAMILY_SCREEN_LOOKALIKES.map((fixture) => fixture.id)).toEqual([
      'broker-fill',
      'recruiter-reschedule',
      'account-reinstated',
    ]);
    expect(familyScopeContinues('kid')).toBe(true);
    expect(familyScopeContinues('adult')).toBe(false);
    expect(familyScopeContinues('unsure')).toBe(false);
    expect(familyScopeContinues('held')).toBe(false);
    for (const fixture of FAMILY_SCREEN_LOOKALIKES) {
      expect(fixture.expect).toBe('silent');
      const text = screenMailText(fixture.body);
      for (const alert of FAMILY_SCREEN_MUST_ALERT) {
        expect(text.includes(alert.signal ?? '')).toBe(false);
      }
      for (const scope of ['adult', 'unsure'] as const) {
        expect(familyScopeContinues(scope)).toBe(false);
      }
    }
  });

  it('keeps the lookalikes and the noise free of those body signals', () => {
    const signals = FAMILY_SCREEN_MUST_ALERT.map((fixture) => fixture.signal ?? '');
    const silent = FAMILY_SCREEN_FIXTURES.filter((fixture) => fixture.expect === 'silent');
    expect(silent).toHaveLength(11);
    for (const fixture of silent) {
      const text = screenMailText(fixture.body);
      for (const signal of signals) expect(text).not.toContain(signal);
    }
  });

  it('alerts only when a scripted judge returns kid for body text that contains the signal', () => {
    const signals = FAMILY_SCREEN_MUST_ALERT.map((fixture) => fixture.signal ?? '');
    for (const fixture of FAMILY_SCREEN_FIXTURES) {
      const text = screenMailText(fixture.body);
      const scope = signals.some((signal) => text.includes(signal)) ? 'kid' : 'adult';
      const alerts = scope === 'kid';
      expect(alerts).toBe(fixture.expect === 'alert');
    }
  });
});

describe('readGmailScreen', () => {
  it('reads the plain-text body, including text past the snippet window', async () => {
    const fixture = FAMILY_SCREEN_MUST_ALERT[0];
    if (!fixture) throw new Error('missing digest fixture');
    const googleFetch = plainFetch(fixture.body, 'notes@example.test');
    const screen = await readGmailScreen(fixture.id, 'token', googleFetch);
    expect(screen).not.toBe('held');
    if (screen === 'held') return;
    expect(screen.title.indexOf(DIGEST_DATE_SIGNAL)).toBeGreaterThan(OLD_SNIPPET_CAP);
    expect(screen.title.startsWith(fixture.subject)).toBe(false);
    expect(screen.title).not.toContain('this snippet must not be the title');
    expect(screen.title).not.toContain('Subject must not be the title');
    expect(screen.sender).toBe('notes@example.test');
    expect(googleFetch).toHaveBeenCalledWith(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${fixture.id}?format=full`,
      'token',
    );
  });

  it('reads a school camp notice whose kid detail is only in the body', async () => {
    const fixture = FAMILY_SCREEN_MUST_ALERT.find((entry) => entry.id === 'school-camp-notice');
    if (!fixture) throw new Error('missing school camp fixture');
    const googleFetch = plainFetch(fixture.body, fixture.sender);
    const screen = await readGmailScreen(fixture.id, 'token', googleFetch);
    expect(screen).not.toBe('held');
    if (screen === 'held') return;
    expect(screen.title).toContain(SCHOOL_CAMP_SIGNAL);
    expect(screen.title.indexOf(SCHOOL_CAMP_SIGNAL)).toBeGreaterThan(OLD_SNIPPET_CAP);
    expect(fixture.subject).not.toContain('Bram');
    expect(fixture.snippet).not.toContain('Bram');
    expect(fixture.snippet).not.toContain('camp');
    expect(screen.sender).toBe(fixture.sender);
  });

  it('reads the HTML when the plain part is a stub', async () => {
    const googleFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        payload: {
          mimeType: 'multipart/alternative',
          headers: [{ name: 'From', value: 'pass@kidscity.example' }],
          parts: [
            { mimeType: 'text/plain', body: { data: b64url('email server blocked HTML') } },
            {
              mimeType: 'text/html',
              body: { data: b64url('<p>Kids City pass and QR for Saturday</p>') },
            },
          ],
        },
      }),
    }) as unknown as GoogleFetch;
    await expect(readGmailScreen('stub-1', 'token', googleFetch)).resolves.toEqual({
      title: 'Kids City pass and QR for Saturday',
      sender: 'pass@kidscity.example',
    });
  });

  it('decodes an html-only body before the screen sees it', async () => {
    const googleFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        payload: {
          mimeType: 'text/html',
          body: { data: b64url('<p>2 adults and a toddler&#39;s seat</p>') },
        },
      }),
    }) as unknown as GoogleFetch;
    await expect(readGmailScreen('html-1', 'token', googleFetch)).resolves.toEqual({
      title: "2 adults and a toddler's seat",
      sender: null,
    });
  });

  it('holds further reads after a quota response and does not fetch them', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const googleFetch = vi.fn().mockImplementation(async () => {
      calls += 1;
      return { ok: false, status: 429, json: async () => ({}) };
    }) as unknown as GoogleFetch;
    await expect(readGmailScreen('a', 'token', googleFetch)).resolves.toBe('held');
    await expect(readGmailScreen('b', 'token', googleFetch)).resolves.toBe('held');
    expect(calls).toBe(1);
    expect(error).toHaveBeenCalledWith(
      { status: 429 },
      'gmail screen: quota, further body reads held',
    );
  });

  it('does not treat a 404 as quota', async () => {
    let calls = 0;
    const googleFetch = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          payload: { mimeType: 'text/plain', body: { data: b64url('hello') } },
        }),
      };
    }) as unknown as GoogleFetch;
    await expect(readGmailScreen('gone', 'token', googleFetch)).rejects.toThrow(/404/);
    await expect(readGmailScreen('next', 'token', googleFetch)).resolves.toEqual({
      title: 'hello',
      sender: null,
    });
    expect(calls).toBe(2);
  });

  it('does not run body reads at the same time', async () => {
    let inFlight = 0;
    let max = 0;
    const googleFetch = vi.fn().mockImplementation(async () => {
      inFlight += 1;
      max = Math.max(max, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 30));
      inFlight -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          payload: { mimeType: 'text/plain', body: { data: b64url('ok') } },
        }),
      };
    }) as unknown as GoogleFetch;
    await Promise.all([
      readGmailScreen('a', 'token', googleFetch),
      readGmailScreen('b', 'token', googleFetch),
      readGmailScreen('c', 'token', googleFetch),
    ]);
    expect(max).toBe(1);
  });
});
