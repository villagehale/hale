import { createHash } from 'node:crypto';
import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import type { SiteChoice } from '../site-choices';
import {
  SIGNUP_PROVIDER_EMAIL_SKILL,
  createProviderEmailWriter,
  oneAllowedProviderEmail,
  pageWrittenOn,
  providerEmailAllowed,
  providerEmailAskBody,
  providerEmailHash,
  providerEmailKnownHosts,
  providerEmailUserMessage,
  providerEmailViolations,
  readProviderEmailAsk,
} from './provider-email';

const HOSTS = ['register.example-rec.test'];
const ON_DOMAIN = 'desk@example-rec.test';
const PAGE_HOST = 'desk@register.example-rec.test';
const OFF_DOMAIN = 'other@evil.test';

const CHOICE = (email: string, label = 'Nov 21'): SiteChoice => ({
  id: 'nov-21',
  label,
  starts_at: '2026-11-21',
  price_cents: 12000,
  waitlist: false,
  billing_note: 'billed December',
  provider_email: email,
});

const FACTS = {
  askedStart: 'January' as string | null,
  shown: `Want me to email them?\n${ON_DOMAIN}`,
  language: 'en',
  pageWritten: pageWrittenOn([
    CHOICE(OFF_DOMAIN),
    { ...CHOICE(ON_DOMAIN), label: 'January waitlist', id: 'jan-wait' },
  ]),
};

describe('which address may be offered', () => {
  it('allows the provider domain and the page host, and refuses another domain', () => {
    expect(providerEmailAllowed(ON_DOMAIN, HOSTS)).toBe(true);
    expect(providerEmailAllowed(PAGE_HOST, HOSTS)).toBe(true);
    expect(providerEmailAllowed('desk@mail.example-rec.test', HOSTS)).toBe(true);
    expect(providerEmailAllowed(OFF_DOMAIN, HOSTS)).toBe(false);
    expect(providerEmailAllowed('rec@example.test', HOSTS)).toBe(false);
    expect(providerEmailAllowed('desk@not-example-rec.test', HOSTS)).toBe(false);
    expect(providerEmailAllowed('desk@example-rec.test.evil.test', HOSTS)).toBe(false);
  });

  it('does not treat a shared signup platform as the provider domain', () => {
    const perfectMind = ['cityofkingston.perfectmind.com'];
    expect(providerEmailAllowed('desk@cityofkingston.perfectmind.com', perfectMind)).toBe(true);
    expect(providerEmailAllowed('desk@mail.cityofkingston.perfectmind.com', perfectMind)).toBe(
      true,
    );
    expect(providerEmailAllowed('desk@perfectmind.com', perfectMind)).toBe(false);
    expect(providerEmailAllowed('desk@other.perfectmind.com', perfectMind)).toBe(false);
    const active = ['anc.ca.apm.activecommunities.com'];
    expect(providerEmailAllowed('desk@activecommunities.com', active)).toBe(false);
    expect(providerEmailAllowed('desk@anc.ca.apm.activecommunities.com', active)).toBe(true);
  });

  it('offers the one on-domain address and none when the page gives two or none', () => {
    const hosts = providerEmailKnownHosts({
      providerHost: 'register.example-rec.test',
      registrationUrl: 'https://register.example-rec.test/register',
    });
    expect(oneAllowedProviderEmail([CHOICE(OFF_DOMAIN), CHOICE(ON_DOMAIN)], hosts)).toBe(ON_DOMAIN);
    expect(
      oneAllowedProviderEmail([CHOICE(ON_DOMAIN), CHOICE(`  ${ON_DOMAIN.toUpperCase()} `)], hosts),
    ).toBe(ON_DOMAIN);
    expect(oneAllowedProviderEmail([CHOICE(OFF_DOMAIN), CHOICE('rec@example.test')], hosts)).toBe(
      null,
    );
    expect(
      oneAllowedProviderEmail([CHOICE(ON_DOMAIN), CHOICE('hello@example-rec.test')], hosts),
    ).toBe(null);
  });

  it('puts the address on its own line and reads it back only from that ask', () => {
    const shown = providerEmailAskBody('Want me to email them?', ON_DOMAIN);
    expect(shown).toBe(`Want me to email them?\n${ON_DOMAIN}`);
    expect(
      readProviderEmailAsk({
        kind: 'options_mismatch',
        providerEmailAsk: { address: ON_DOMAIN, messageId: 'msg-1', shown },
      }),
    ).toEqual({ address: ON_DOMAIN, messageId: 'msg-1', shown });
    expect(
      readProviderEmailAsk({
        providerEmailAsk: { address: ON_DOMAIN, messageId: 'msg-1', shown: 'no address here' },
      }),
    ).toBeNull();
  });

  it('hashes the normalized address and nothing that looks like the address', () => {
    const hash = providerEmailHash(ON_DOMAIN);
    expect(hash).toBe(createHash('sha256').update(ON_DOMAIN).digest('hex'));
    expect(hash).not.toContain('@');
    expect(hash).not.toContain(ON_DOMAIN);
  });
});

describe('what may be in the email', () => {
  it('refuses page words, another address, and a link, and allows the start the parent asked for', () => {
    expect(
      providerEmailViolations({ subject: 'A later start', body: 'Could January be added?' }, FACTS),
    ).toEqual([]);
    expect(
      providerEmailViolations(
        { subject: 'Start', body: 'The site currently offers: Nov 21.' },
        FACTS,
      ),
    ).toContain('page words');
    expect(
      providerEmailViolations({ subject: 'Start', body: `Write ${OFF_DOMAIN} please.` }, FACTS),
    ).toContain('an address');
    expect(
      providerEmailViolations({ subject: 'Start', body: 'See register.example-rec.test.' }, FACTS),
    ).toContain('a link');
  });

  it('allows a page string the parent was shown', () => {
    const shown = `The page says Nov 21.\n${ON_DOMAIN}`;
    expect(
      providerEmailViolations(
        { subject: 'Nov 21', body: 'Could January be added instead of Nov 21?' },
        { ...FACTS, shown },
      ),
    ).not.toContain('page words');
  });

  it('does not hand the page words to the model', () => {
    const message = providerEmailUserMessage(FACTS, null);
    expect(message).not.toContain('Nov 21');
    expect(message).not.toContain('billed December');
    expect(message).not.toContain(OFF_DOMAIN);
    expect(message).toContain(ON_DOMAIN);
  });
});

describe('the provider email writer', () => {
  function client(drafts: { subject: string; body: string }[]): AgentClient {
    const pending = [...drafts];
    return {
      messages: {
        create: async () => {
          const draft = pending.shift();
          if (!draft) throw new Error('no draft');
          return {
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: JSON.stringify(draft) }],
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      },
    } as unknown as AgentClient;
  }

  it('loads the skill and returns a draft the gate accepts', async () => {
    vi.stubEnv('HALE_LLM_NO_STREAM', '1');
    const skill = await loadCronSkill(SIGNUP_PROVIDER_EMAIL_SKILL);
    expect(skill.meta.task).toBe('draft');
    expect(skill.instructions).not.toContain('The parent asked for');
    const writer = createProviderEmailWriter(() =>
      client([{ subject: 'A later start', body: 'Could January be added?' }]),
    );
    expect(await writer.write(FACTS)).toEqual({
      ok: true,
      subject: 'A later start',
      body: 'Could January be added?',
    });
    vi.unstubAllEnvs();
  });

  it('retries a draft that carries the page, then gives up without a stock email', async () => {
    vi.stubEnv('HALE_LLM_NO_STREAM', '1');
    const writer = createProviderEmailWriter(() =>
      client([
        { subject: 'Start', body: 'The site currently offers: Nov 21.' },
        { subject: 'Start', body: 'The site currently offers: January waitlist.' },
      ]),
    );
    expect(await writer.write(FACTS)).toEqual({ ok: false, reason: 'unusable' });
    vi.unstubAllEnvs();
  });

  it('names a missing client and does not invent an email', async () => {
    expect(await createProviderEmailWriter(() => null).write(FACTS)).toEqual({
      ok: false,
      reason: 'no_client',
    });
  });
});
