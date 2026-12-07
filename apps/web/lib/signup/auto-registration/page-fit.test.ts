import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type DryRunIdentity, identityFields, parseDryRunIdentity } from './identity';
import {
  accountUsernameFor,
  classifyDryRunGap,
  coverDryRunGap,
  pageFieldGaps,
  pickBestSession,
  readClassSessions,
  registrationFields,
  siteTermsLabels,
  usernameFits,
} from './page-fit';

const NOW = new Date('2026-12-07T18:00:00.000Z');
const BUSY = [{ startsAt: '2026-12-07T21:00:00.000Z', endsAt: '2026-12-07T22:00:00.000Z' }];

function html(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function identity(): DryRunIdentity {
  const parsed = parseDryRunIdentity(
    JSON.parse(readFileSync(new URL('./example-identity.json', import.meta.url), 'utf8')),
  );
  if (!parsed) throw new Error('example identity');
  return parsed;
}

const fixed = () => Buffer.alloc(4, 0);

describe('recorded dry-run gaps', () => {
  it('maps every site terms checkbox to the parent yes, including two', () => {
    const denver = html('denver-activenet-terms.html');
    const named = identityFields(identity()).map((field) => field.name);
    expect(named).toContain('waiver_terms');
    expect(named).not.toContain('I agree to the Denver Terms of Use');
    expect(siteTermsLabels(denver)).toEqual([
      'I agree to the Denver Terms of Use',
      'I agree to the Active Network Terms and Privacy Policy',
    ]);
    const fields = registrationFields(identity(), { html: denver, now: NOW });
    for (const label of siteTermsLabels(denver)) {
      expect(fields).toContainEqual({ kind: 'checkbox', name: label, value: 'yes' });
    }
    expect(siteTermsLabels(html('mississauga-activenet-terms.html'))).toEqual([
      'I agree to the Terms of Use and Privacy Policy',
    ]);
  });

  it('asks once for a parent gender the family has never stored', () => {
    const page = html('milton-perfectmind-gender.html');
    expect(pageFieldGaps(page, {})).toEqual([
      { key: 'parent_gender', label: 'Parent/guardian Gender' },
    ]);
    expect(pageFieldGaps(page, { parent_gender: 'woman' })).toEqual([]);
    expect(classifyDryRunGap('Gender')).toEqual({
      kind: 'ask',
      key: 'parent_gender',
      label: 'Gender',
    });
    const covered = coverDryRunGap({
      detail: 'Gender',
      identity: identity(),
      html: page,
      busy: [],
      now: NOW,
      answers: { parent_gender: 'woman' },
      heldUsername: null,
    });
    expect(covered.fields).toEqual([{ kind: 'radio', name: 'parent_gender', value: 'woman' }]);
    expect(covered.awaiting).toBeNull();
  });

  it('does not use an email as a username that must contain letters and numbers', () => {
    const page = html('tulsa-recdesk-username.html');
    const who = identity();
    expect(
      usernameFits(who.account.email, {
        lettersAndNumbers: true,
        notEmail: true,
        minLength: null,
        maxLength: null,
      }),
    ).toBe(false);
    const fields = registrationFields(who, { html: page, now: NOW, random: fixed });
    const username = fields.find((field) => field.name === 'account_username')?.value ?? '';
    expect(username).toBe('testparent0000');
    expect(username).not.toContain('@');
    expect(
      usernameFits(username, {
        lettersAndNumbers: true,
        notEmail: true,
        minLength: null,
        maxLength: null,
      }),
    ).toBe(true);
    expect(
      accountUsernameFor({
        email: who.account.email,
        parentName: 'Test Parent',
        html: page,
        random: fixed,
      }),
    ).toBe('testparent0000');
    expect(
      accountUsernameFor({
        email: 'ada1',
        parentName: 'Test Parent',
        html: '<p>no username here</p>',
      }),
    ).toBeNull();
  });

  it('picks the session that fits the child age and the open calendar', () => {
    const page = html('boulder-amilia-sessions.html');
    const sessions = readClassSessions(page);
    expect(sessions.map((session) => session.label)).toEqual([
      'Tiny Tumble',
      'Saturday Tumble',
      'Big Tumble',
    ]);
    const picked = pickBestSession(sessions, {
      childDob: '2021-04-02',
      busy: BUSY,
      now: NOW,
    });
    expect(picked?.label).toBe('Saturday Tumble');
    const fields = registrationFields(identity(), { html: page, busy: BUSY, now: NOW });
    expect(fields).toContainEqual({
      kind: 'text',
      name: 'class_session',
      value: 'Saturday Tumble',
    });
    expect(identityFields(identity()).some((field) => field.name === 'class_session')).toBe(false);
  });
});
