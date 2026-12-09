import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pendingApprovalReplyText, planReplyViolations } from '../plan/writer';
import { SIGNUP_PENDING_APPROVAL_ENABLED_ENV } from './flag';
import { freshAutoRun } from './flow';
import {
  clearActivationPollCache,
  noteApprovalKind,
  resolveActivationRead,
  reusePolledRead,
} from './gmail-inbox';
import { addBusinessDays, signInResumeEngineFlags } from './pending-approval';
import { persistedRecord } from './persist';
import { readGmailAccountNotes, readGmailActivationLink } from './verify-gmail';

const dir = dirname(fileURLToPath(import.meta.url));
const ajax = readFileSync(join(dir, 'fixtures/ajax-approval-email.txt'), 'utf8');
const TORONTO = 'anc.ca.apm.activecommunities.com';
const TORONTO_LINK =
  'https://anc.ca.apm.activecommunities.com/toronto/ActiveNet_Login/NewAccountActivation?id=fixture-toronto-token';

describe('staff-approval mail', () => {
  afterEach(() => {
    clearActivationPollCache();
    vi.unstubAllEnvs();
  });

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
    ).toEqual({ status: 'pending_approval', atMs: 1 });
    const later = {
      id: 'm2',
      subject: 'Account approved',
      body: 'You can sign in.',
      internalDateMs: 5,
      hasActivationLink: false,
    };
    const judged: string[] = [];
    expect(
      await resolveActivationRead(
        { ok: false, reason: 'none' },
        async () => [note, later],
        async (item) => {
          judged.push(item.id);
          return item.id === 'm2' ? 'approved' : 'other';
        },
        true,
      ),
    ).toEqual({ status: 'approved', atMs: 5 });
    expect(judged).toEqual(['m1', 'm2']);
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

  it('does not remember a failed judgment, and reuses one mailbox snapshot', async () => {
    clearActivationPollCache();
    const judge = vi
      .fn<() => Promise<'approved' | null>>()
      .mockRejectedValueOnce(new Error('model'))
      .mockResolvedValueOnce('approved');
    expect(await noteApprovalKind('mail-1', judge)).toBeNull();
    expect(await noteApprovalKind('mail-1', judge)).toBe('approved');
    expect(judge).toHaveBeenCalledTimes(2);
    let loads = 0;
    const first = await reusePolledRead('family', 1_000, async () => {
      loads += 1;
      return { status: 'none' };
    });
    const second = await reusePolledRead('family', 1_000 + 5_000, async () => {
      loads += 1;
      return { status: 'approved', atMs: 2 };
    });
    expect(first).toEqual({ status: 'none' });
    expect(second).toEqual({ status: 'none' });
    expect(loads).toBe(1);
  });

  it('reads each Gmail list and message once, and caps a sweep', async () => {
    let gets = 0;
    let lists = 0;
    const fetchImpl = (async (url: string) => {
      const text = String(url);
      if (text.includes('/messages?')) {
        lists += 1;
        return Response.json({ messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
      }
      gets += 1;
      return Response.json({
        internalDate: String(Date.parse('2026-12-06T12:00:00.000Z')),
        payload: {
          headers: [
            { name: 'From', value: 'Town of Ajax <ajax@active.com>' },
            { name: 'To', value: 'test.parent@example.com' },
            { name: 'Subject', value: 'Account Request' },
          ],
          mimeType: 'text/plain',
          body: { data: Buffer.from('waiting on staff').toString('base64url') },
        },
      });
    }) as typeof fetch;
    const memo = { lists: new Map(), messages: new Map() };
    const mail = {
      accessToken: 'token',
      providerHost: 'anc.ca.apm.activecommunities.com',
      since: new Date('2026-12-01T00:00:00.000Z'),
      accountEmail: 'test.parent@example.com',
      memo,
      fetchImpl,
    };
    await readGmailActivationLink(mail);
    const firstGets = gets;
    const firstLists = lists;
    await readGmailAccountNotes(mail);
    expect(gets).toBe(firstGets);
    expect(lists).toBe(firstLists);
    const capped = await readGmailAccountNotes({ ...mail, memo: undefined, maxMessages: 1 });
    expect(capped === 'unreadable' ? 0 : capped.length).toBeLessThanOrEqual(1);
    expect(gets).toBe(firstGets + 1);
  });

  it('leaves the staff-approval keys off an ordinary offer while the flag is off', () => {
    vi.stubEnv(SIGNUP_PENDING_APPROVAL_ENABLED_ENV, '');
    const off = persistedRecord(freshAutoRun(), []);
    for (const key of [
      'pendingSince',
      'signInResume',
      'pendingNotice',
      'pendingNoticeAttempts',
      'judgedMailIds',
      'approvalSeen',
    ]) {
      expect(off).not.toHaveProperty(key);
    }
    vi.stubEnv(SIGNUP_PENDING_APPROVAL_ENABLED_ENV, 'true');
    expect(persistedRecord(freshAutoRun(), [])).toHaveProperty('pendingSince', null);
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
