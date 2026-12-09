import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { pendingApprovalReplyText, planReplyViolations } from '../plan/writer';
import { resolveActivationRead } from './gmail-inbox';
import { addBusinessDays, signInResumeEngineFlags } from './pending-approval';
import { readGmailAccountNotes } from './verify-gmail';

const dir = dirname(fileURLToPath(import.meta.url));
const ajax = readFileSync(join(dir, 'fixtures/ajax-approval-email.txt'), 'utf8');
const TORONTO = 'anc.ca.apm.activecommunities.com';
const TORONTO_LINK =
  'https://anc.ca.apm.activecommunities.com/toronto/ActiveNet_Login/NewAccountActivation?id=fixture-toronto-token';

describe('staff-approval mail', () => {
  it('returns an activation link without asking the model, flag on or off', async () => {
    const judge = vi.fn();
    const loadNote = vi.fn(async () => {
      throw new Error('note');
    });
    for (const flagOn of [true, false]) {
      const read = await resolveActivationRead(
        { ok: true, link: TORONTO_LINK },
        loadNote,
        judge,
        flagOn,
      );
      expect(read).toEqual({ status: 'link', url: TORONTO_LINK });
    }
    expect(judge).not.toHaveBeenCalled();
    expect(loadNote).not.toHaveBeenCalled();
  });

  it('does not judge a no-link note while the flag is off', async () => {
    const judge = vi.fn(async () => 'pending_approval' as const);
    const read = await resolveActivationRead(
      { ok: false, reason: 'none' },
      async () => ({
        id: 'm1',
        subject: 'Account Request',
        body: 'waiting',
        internalDateMs: 1,
        hasActivationLink: false,
      }),
      judge,
      false,
    );
    expect(read).toEqual({ status: 'none' });
    expect(judge).not.toHaveBeenCalled();
  });

  it('parks when the model reads a staff-approval note, and keeps polling on any other reading', async () => {
    const note = {
      id: 'm1',
      subject: 'Account Request',
      body: 'waiting',
      internalDateMs: 1,
      hasActivationLink: false,
    };
    expect(
      await resolveActivationRead(
        { ok: false, reason: 'none' },
        async () => note,
        async () => 'pending_approval',
        true,
      ),
    ).toEqual({ status: 'pending_approval' });
    expect(
      await resolveActivationRead(
        { ok: false, reason: 'none' },
        async () => note,
        async () => 'other',
        true,
      ),
    ).toEqual({ status: 'none' });
    expect(
      await resolveActivationRead(
        { ok: false, reason: 'none' },
        async () => note,
        async () => {
          throw new Error('model');
        },
        true,
      ),
    ).toEqual({ status: 'none' });
  });

  it('reads an Ajax-style note as having no activation link and does not log it', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string) => {
      if (String(url).includes('/messages?')) {
        return Response.json({ messages: [{ id: 'ajax-1' }] });
      }
      return Response.json({
        internalDate: String(Date.parse('2026-12-06T12:00:00.000Z')),
        payload: {
          headers: [
            { name: 'From', value: 'Town of Ajax <ajax@active.com>' },
            { name: 'To', value: 'test.parent@example.com' },
            { name: 'Subject', value: 'Account Request' },
          ],
          mimeType: 'text/plain',
          body: { data: Buffer.from(ajax).toString('base64url') },
        },
      });
    }) as typeof fetch;
    const notes = await readGmailAccountNotes({
      accessToken: 'token',
      providerHost: TORONTO,
      since: new Date('2026-12-01T00:00:00.000Z'),
      accountEmail: 'test.parent@example.com',
      fetchImpl,
    });
    expect(notes).not.toBe('unreadable');
    if (notes === 'unreadable') return;
    expect(notes[0]?.hasActivationLink).toBe(false);
    expect(notes[0]?.subject).toBe('Account Request');
    const logged = [info, warn].flatMap((spy) => spy.mock.calls.flat().map(String)).join(' ');
    expect(logged).not.toContain('fixture-ajax-token');
    expect(logged).not.toContain('482913');
  });
});

const PENDING_FACTS = {
  moment: 'pending_approval' as const,
  mode: 'auto' as const,
  childFirstName: 'Ada',
  opensAt: { local: '', timeZone: 'UTC' },
  sessions: [{ label: 'Preschool Swim', startsAt: '', endsAt: '', priceCents: null }],
  maxPriceCents: null,
  waiverAccepted: null,
  question: null,
  refusal: null,
  run: null,
  language: 'en',
};

describe('the parent text', () => {
  it('keeps short bubbles and refuses a long one or a link', () => {
    const text = pendingApprovalReplyText(
      'The city still has to approve it.\n\nI will finish once they do.',
    );
    expect(text).toBe('The city still has to approve it.\n\nI will finish once they do.');
    expect(planReplyViolations(text, PENDING_FACTS)).toEqual([]);
    expect(planReplyViolations('x'.repeat(81), PENDING_FACTS).join(' ')).toContain('80');
    expect(
      planReplyViolations('See https://city.example/approve', PENDING_FACTS).join(' '),
    ).toContain('link');
  });
});

describe('the wait', () => {
  it('counts business days and skips the weekend', () => {
    const friday = new Date('2026-12-11T15:00:00.000Z');
    expect(addBusinessDays(friday, 1, 'UTC').toISOString()).toBe('2026-12-14T15:00:00.000Z');
    expect(addBusinessDays(friday, 3, 'UTC').toISOString()).toBe('2026-12-16T15:00:00.000Z');
    expect(addBusinessDays(new Date('2026-12-12T15:00:00.000Z'), 1, 'UTC').toISOString()).toBe(
      '2026-12-14T15:00:00.000Z',
    );
    expect(addBusinessDays(friday, 1, 'Not/AZone').toISOString()).toBe('2026-12-14T15:00:00.000Z');
  });

  it('signs in with the stored account and does not create another', () => {
    expect(
      signInResumeEngineFlags({
        signInResume: true,
        creatingAccount: false,
        hasCredentials: true,
        accountCreate: true,
      }),
    ).toEqual({ generatedAccount: true, generatedAccountSignIn: true, accountCreate: false });
    expect(
      signInResumeEngineFlags({
        signInResume: true,
        creatingAccount: true,
        hasCredentials: false,
        accountCreate: true,
      }),
    ).toEqual({ generatedAccount: false, generatedAccountSignIn: false, accountCreate: false });
    expect(
      signInResumeEngineFlags({
        signInResume: false,
        creatingAccount: true,
        hasCredentials: true,
        accountCreate: true,
      }),
    ).toEqual({ generatedAccount: true, generatedAccountSignIn: false, accountCreate: true });
  });
});
