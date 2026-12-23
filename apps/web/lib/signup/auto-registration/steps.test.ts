import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONNECTOR_SCOPES } from '~/lib/integrations/google-oauth';
import { redactSignupAudit } from '../audit';
import { decryptWithDek, encryptWithDek } from '../credentials/envelope';
import { storeGeneratedAccount } from './account';
import { emptyCaptcha, noteCaptcha, solverDecision } from './captcha';
import { advance, autoActionAudit, decideAutoStep, freshAutoRun, parentActionsCount } from './flow';
import {
  blankMemory,
  isKnown,
  memoryWithPlanWaiver,
  nextAsk,
  remember,
  requiredFromPage,
} from './memory';
import { accountUsernameFor } from './page-fit';
import { readGmailVerification } from './verify-gmail';
import {
  chooseVerifyChannel,
  gmailReadAllowed,
  readVerification,
  verificationSearch,
} from './verify-mail';

const ALL = [
  'child_first_name',
  'child_last_name',
  'child_dob',
  'parent_name',
  'parent_email',
  'parent_phone',
  'street_address',
  'emergency_contact',
  'medical_notes',
  'allergy_notes',
  'waiver',
] as const;

function complete() {
  return remember(
    remember(
      remember(
        {
          ...blankMemory(),
          childFirstName: 'Ada',
          childLastName: 'Lovelace',
          childDob: '2022-04-03',
          parentName: 'Parent',
          parentEmail: 'parent@example.test',
          parentPhone: '+14165550100',
          streetAddress: '1 Main Street',
          medicalNotes: '',
          allergyNotes: 'peanuts',
          waiverAccepted: true,
        },
        {
          field: 'emergency_contact',
          value: { name: 'Sam', phone: '+14165550199', relationship: 'aunt' },
        },
      ),
      { field: 'medical_notes', value: '' },
    ),
    { field: 'waiver', value: true },
  );
}

describe('memory-first fill', () => {
  it('asks nothing when every required field is already known', () => {
    const memory = complete();
    for (const field of ALL) expect(isKnown(memory, field)).toBe(true);
    expect(nextAsk(memory, ALL, [])).toBeNull();
    const step = decideAutoStep({
      state: freshAutoRun(),
      memory,
      required: ALL,
      alreadyApproved: true,
    });
    expect(step.effect).toEqual({ type: 'create_account' });
    expect(step.state.actions).toEqual(['yes']);
  });

  it('treats an empty medical note as known and a null one as never seen', () => {
    const none = remember(blankMemory(), { field: 'medical_notes', value: '' });
    expect(isKnown(none, 'medical_notes')).toBe(true);
    expect(isKnown(blankMemory(), 'medical_notes')).toBe(false);
    expect(isKnown(remember(blankMemory(), { field: 'waiver', value: false }), 'waiver')).toBe(
      true,
    );
    expect(isKnown(blankMemory(), 'waiver')).toBe(false);
  });

  it('reads street, phone, emergency, and waiver off the page and not off a parent sentence', () => {
    const html =
      '<form>Street address<input required> Emergency contact phone Allergy notes Waiver</form>';
    expect(requiredFromPage(html, false)).toEqual([
      'child_first_name',
      'child_last_name',
      'child_dob',
      'parent_name',
      'parent_email',
      'street_address',
      'parent_phone',
      'emergency_contact',
      'allergy_notes',
      'waiver',
    ]);
    expect(requiredFromPage('<form>child name</form>', true)).toContain('street_address');
    expect(requiredFromPage('<form>child name</form>', false)).not.toContain('street_address');
  });

  it('skips the waiver ask when the plan already accepted it', () => {
    const memory = { ...complete(), waiverAccepted: null };
    expect(nextAsk(memory, ALL, [])).toBe('waiver');
    const accepted = memoryWithPlanWaiver(memory, true);
    expect(isKnown(accepted, 'waiver')).toBe(true);
    expect(nextAsk(accepted, ALL, [])).toBeNull();
    const step = decideAutoStep({
      state: freshAutoRun(),
      memory: accepted,
      required: ALL,
      alreadyApproved: true,
    });
    expect(step.effect).toEqual({ type: 'create_account' });
    expect(step.state.pendingField).toBeNull();
    expect(memoryWithPlanWaiver(memory, false).waiverAccepted).toBeNull();
    expect(memoryWithPlanWaiver({ ...memory, waiverAccepted: false }, true).waiverAccepted).toBe(
      false,
    );
  });
});

describe('ask once, then remember', () => {
  it('asks for a street Hale has never seen, stores it, and does not ask again', () => {
    const required = ['street_address'] as const;
    const first = advance(freshAutoRun(), {
      type: 'start',
      memory: blankMemory(),
      required,
    });
    expect(first.effect).toEqual({ type: 'ask_field', field: 'street_address' });
    const again = advance(first.state, { type: 'start', memory: blankMemory(), required });
    expect(again.effect).toEqual({ type: 'none' });

    const stored = remember(blankMemory(), { field: 'street_address', value: '1 Main Street' });
    const resumed = advance(first.state, { type: 'start', memory: stored, required });
    expect(resumed.effect).toEqual({ type: 'needs_yes' });
    expect(resumed.state.phase).not.toBe('awaiting_field');
    expect(resumed.state.pendingField).toBeNull();

    const memory = remember(blankMemory(), { field: 'street_address', value: '1 Main Street' });
    const answered = advance(first.state, {
      type: 'field_answered',
      field: 'street_address',
      stillMissing: !isKnown(memory, 'street_address'),
      memory,
      required,
    });
    expect(answered.state.actions).toEqual(['field_answer']);
    expect(answered.effect).toEqual({ type: 'needs_yes' });
    expect(isKnown(memory, 'street_address')).toBe(true);

    const later = advance(answered.state, { type: 'start', memory, required });
    expect(later.effect).toEqual({ type: 'needs_yes' });
    expect(later.state.actions).toEqual(['field_answer']);
  });

  it('does not continue a parked date of birth that is only derived', () => {
    const memory = { ...complete(), childDob: null };
    const asked = decideAutoStep({
      state: freshAutoRun(),
      memory,
      required: ALL,
      alreadyApproved: true,
    });
    expect(asked.effect).toEqual({ type: 'ask_field', field: 'child_dob' });
    const again = decideAutoStep({
      state: asked.state,
      memory,
      required: ALL,
      alreadyApproved: true,
    });
    expect(again.effect).toEqual({ type: 'none' });
    expect(again.state.phase).toBe('awaiting_field');
    expect(again.state.pendingField).toBe('child_dob');
  });

  it('continues a parked date of birth once memory holds the confirmed date', () => {
    const derived = { ...complete(), childDob: null };
    const asked = decideAutoStep({
      state: freshAutoRun(),
      memory: derived,
      required: ALL,
      alreadyApproved: true,
    });
    expect(asked.state.pendingField).toBe('child_dob');
    const resumed = decideAutoStep({
      state: asked.state,
      memory: complete(),
      required: ALL,
      alreadyApproved: true,
    });
    expect(resumed.effect).toEqual({ type: 'create_account' });
    expect(resumed.state.phase).not.toBe('awaiting_field');
    expect(resumed.state.pendingField).toBeNull();
  });

  it('walks through a field that is still missing after the one answer', () => {
    const asked = advance(freshAutoRun(), {
      type: 'start',
      memory: blankMemory(),
      required: ['street_address'],
    });
    const stuck = advance(asked.state, {
      type: 'field_answered',
      field: 'street_address',
      stillMissing: true,
      memory: blankMemory(),
      required: ['street_address'],
    });
    expect(stuck.effect).toEqual({ type: 'walkthrough', reason: 'field_unfilled' });
  });
});

describe('gmail verification', () => {
  it('uses the existing readonly scope and never a send scope', () => {
    expect(gmailReadAllowed(CONNECTOR_SCOPES.gmail)).toBe(true);
    expect(CONNECTOR_SCOPES.gmail.join(' ')).not.toContain('gmail.send');
    expect(gmailReadAllowed(['https://www.googleapis.com/auth/gmail.compose'])).toBe(false);
    expect(chooseVerifyChannel({ email: true, sms: true })).toBe('email');
    expect(chooseVerifyChannel({ email: false, sms: true })).toBe('sms');
  });

  it('searches one recent message from the provider domain and reads only that hit', () => {
    const since = new Date('2026-12-07T08:00:00.000Z');
    expect(verificationSearch({ providerHost: 'www.register.example.com', since })).toEqual({
      q: `from:register.example.com after:${Math.floor(since.getTime() / 1000)}`,
      maxResults: 1,
    });
    expect(
      readVerification(
        {
          from: 'City Rec <noreply@register.example.com>',
          body: 'Confirm https://register.example.com/verify?t=abc and ignore https://evil.test/x',
        },
        'register.example.com',
      ),
    ).toEqual({ kind: 'link', value: 'https://register.example.com/verify?t=abc' });
    expect(
      readVerification(
        { from: 'noreply@register.example.com', body: 'Your code is 482913.' },
        'register.example.com',
      ),
    ).toEqual({ kind: 'code', value: '482913' });
    expect(
      readVerification({ from: 'other@gmail.com', body: '123456' }, 'register.example.com'),
    ).toBeNull();
  });

  it('lists one message and reads it, and does not call send', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      if (String(url).includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          payload: {
            headers: [{ name: 'From', value: 'noreply@register.example.com' }],
            mimeType: 'text/plain',
            body: { data: Buffer.from('code 445566').toString('base64url') },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const read = await readGmailVerification({
      accessToken: 'token',
      providerHost: 'register.example.com',
      since: new Date('2026-12-07T08:00:00.000Z'),
      fetchImpl,
    });
    expect(read).toEqual({ ok: true, found: { kind: 'code', value: '445566' } });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('maxResults=1');
    expect(urls[0]).toContain('from%3Aregister.example.com');
    expect(urls[1]).toContain('/messages/m1?format=full');
    expect(urls.join(' ')).not.toContain('/send');
  });

  it('parks an SMS-only code without counting a relay', () => {
    const parked = advance(freshAutoRun(), {
      type: 'verify',
      offered: { email: false, sms: true },
      gmail: 'readable',
    });
    expect(parked.state.phase).toBe('awaiting_parent_code');
    expect(parked.effect).toEqual({ type: 'await_code', reason: 'sms_only' });
    expect(parked.state.actions).not.toContain('code_relay');
  });

  it('reads Gmail when email is offered, and parks when Gmail is not connected', () => {
    const read = advance(freshAutoRun(), {
      type: 'verify',
      offered: { email: true, sms: true },
      gmail: 'readable',
    });
    expect(read.effect).toEqual({ type: 'read_gmail' });
    expect(read.state.phase).toBe('registering');
    const parked = advance(freshAutoRun(), {
      type: 'verify',
      offered: { email: true, sms: false },
      gmail: 'not_connected',
    });
    expect(parked.effect).toEqual({ type: 'await_code', reason: 'gmail_not_connected' });
    expect(parked.state.actions).not.toContain('code_relay');
  });
});

describe('captcha and the two parent actions', () => {
  it('counts yes and pay on the happy path, and keeps the other types', () => {
    let step = decideAutoStep({
      state: freshAutoRun(),
      memory: complete(),
      required: ALL,
      alreadyApproved: true,
    });
    expect(step.effect).toEqual({ type: 'create_account' });
    step = advance(step.state, { type: 'account_stored' });
    expect(step.effect).toEqual({ type: 'register' });
    step = advance(step.state, { type: 'reached_payment' });
    expect(step.effect).toEqual({ type: 'pay_link' });
    expect(step.state.actions).toEqual(['yes', 'pay']);
    expect(parentActionsCount(step.state)).toBe(2);
    const relay = advance(step.state, { type: 'code_relayed' });
    expect(relay.state.actions).toEqual(['yes', 'pay', 'code_relay']);
    const audit = redactSignupAudit(autoActionAudit(relay.state)) as {
      parent_actions_count: number;
      parent_action_types: string[];
    };
    expect(audit.parent_actions_count).toBe(3);
    expect(audit.parent_action_types).toEqual(['yes', 'pay', 'code_relay']);
    expect(JSON.stringify(audit)).not.toContain('1 Main Street');
  });

  it('sends one create-account link when the account solver fails, and does not send it again', () => {
    const yes = advance(freshAutoRun(), { type: 'parent_yes' });
    const failed = advance(yes.state, {
      type: 'captcha',
      step: 'account',
      solver: 'failed',
      vendor: 'recaptcha',
      durationMs: 800,
    });
    expect(failed.effect).toEqual({ type: 'send_account_link' });
    expect(failed.state.phase).toBe('awaiting_parent_account');
    expect(failed.state.actions).toContain('account_link');
    const again = advance(failed.state, {
      type: 'captcha',
      step: 'account',
      solver: 'timeout',
      vendor: 'hcaptcha',
      durationMs: 120_000,
    });
    expect(again.effect).toEqual({ type: 'none' });
    expect(again.state.actions.filter((action) => action === 'account_link')).toHaveLength(1);
    const back = advance(again.state, { type: 'parent_in' });
    expect(back.state.phase).toBe('registering');
    expect(back.effect).toEqual({ type: 'login_card' });
  });

  it('walks through a captcha the solver could not finish on the registration page', () => {
    const blocked = advance(
      { ...freshAutoRun(), phase: 'registering', parentSaidYes: true },
      {
        type: 'captcha',
        step: 'registration',
        solver: 'timeout',
        vendor: 'turnstile',
        durationMs: null,
      },
    );
    expect(blocked.effect).toEqual({ type: 'walkthrough', reason: 'registration_blocked' });
    const page = advance(freshAutoRun({ hasStoredLogin: true }), {
      type: 'blocked',
      where: 'registration',
    });
    expect(page.effect).toEqual({ type: 'walkthrough', reason: 'registration_blocked' });
  });

  it('records vendor, start, success, and time, and ignores the page url', () => {
    const started = noteCaptcha(
      emptyCaptcha(),
      {
        type: 'BrowserUse.captchaSolverStarted',
        data: { vendor: 'recaptcha', url: 'https://secret.example/token' },
      },
      1_000,
    );
    const finished = noteCaptcha(
      started,
      {
        type: 'BrowserUse.captchaSolverFinished',
        data: {
          vendor: 'recaptcha',
          success: true,
          durationMs: 40,
          url: 'https://secret.example/token',
        },
      },
      1_040,
    );
    expect(finished).toEqual({
      vendor: 'recaptcha',
      started: true,
      success: true,
      durationMs: 40,
      startedAtMs: 1_000,
    });
    expect(JSON.stringify(finished)).not.toContain('secret.example');
    expect(solverDecision(started, 1_000 + 120_000)).toBe('timeout');
    expect(solverDecision(finished, 2_000)).toBe('success');
  });
});

describe('account password', () => {
  it('stores a generated password only after yes, and only as ciphertext', async () => {
    const dek = randomBytes(32);
    let saved = '';
    const refused = await storeGeneratedAccount({
      parentSaidYes: false,
      credentialsEnabled: true,
      save: async () => {
        throw new Error('should not save');
      },
    });
    expect(refused).toEqual({ ok: false, reason: 'needs_yes' });
    const dark = await storeGeneratedAccount({
      parentSaidYes: true,
      credentialsEnabled: false,
      save: async () => ({ ok: true }),
    });
    expect(dark).toEqual({ ok: false, reason: 'flag_off' });
    const stored = await storeGeneratedAccount({
      parentSaidYes: true,
      credentialsEnabled: true,
      random: () => Buffer.from('0123456789abcdef01234567'),
      save: async (password) => {
        saved = password;
        const blob = encryptWithDek(dek, password);
        expect(blob).not.toBe(password);
        expect(decryptWithDek(dek, blob)).toBe(password);
        return { ok: true };
      },
    });
    expect(stored).toEqual({ ok: true });
    expect(saved.startsWith('A1!')).toBe(true);
    expect(saved).not.toContain(' ');
  });
});

describe('ask once for a page field', () => {
  it('asks for the parent gender, then continues with the saved answer', () => {
    const gap = { key: 'parent_gender', label: 'Parent/guardian Gender' };
    const memory = complete();
    const first = decideAutoStep({
      state: freshAutoRun({ pageQueue: [gap], accountUsername: 'testparent0000' }),
      memory,
      required: ALL,
      alreadyApproved: true,
    });
    expect(first.effect).toEqual({ type: 'ask_page_field', field: gap });
    const answered = advance(first.state, {
      type: 'page_field_answered',
      key: gap.key,
      stillMissing: false,
      memory: { ...memory, pageAnswers: { parent_gender: 'woman' } },
      required: ALL,
    });
    expect(answered.effect).toEqual({ type: 'create_account' });
    expect(answered.state.accountUsername).toBe('testparent0000');
    const again = decideAutoStep({
      state: answered.state,
      memory: { ...memory, pageAnswers: { parent_gender: 'woman' } },
      required: ALL,
      alreadyApproved: true,
    });
    expect(again.effect.type).not.toBe('ask_page_field');
  });

  it('keeps the family email when the page states no username rule', () => {
    expect(
      accountUsernameFor({
        html: '<p>Email</p>',
        email: 'parent@example.com',
        parentName: 'Test Parent',
      }),
    ).toBeNull();
  });
});
