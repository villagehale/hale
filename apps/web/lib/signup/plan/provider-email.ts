import { createHash } from 'node:crypto';
import { type AgentClient, hasGarbledText, pickLane } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { contactsOutside } from '~/lib/format/contact-shape';
import { hasLinkShape } from '~/lib/format/link-shape';
import { pageOps } from '~/lib/monitoring/failure-page';
import { ownRegistrableDomain } from '~/lib/official-host';
import { forceToolJson } from '~/lib/pipeline/structured';
import { signupProviderHostAliases } from '../activenet-host';
import { foldWords, quotesParentWords } from '../parent-quote';
import type { SiteChoice } from '../site-choices';
import type { SendStamp } from '../store';
import { REGISTRATION_PLATFORM_HOST_MARKERS } from './towns';

/**
 * VIL-845. An email to a provider after a plan's options did not match.
 *
 * The parent sees the exact address in the message they answer. The send goes only to that
 * address, and only when it is on the provider's own domain or a domain the page is known
 * by. The subject and body are model-written from those facts. A draft that cannot be
 * written sends nothing.
 */

export const SIGNUP_PROVIDER_EMAIL_SKILL = 'signup-provider-email';
export const SIGNUP_PROVIDER_EMAIL_TOOL = 'signup_provider_email';
const SIGNUP_PROVIDER_EMAIL_MAX_TOKENS = 400;
const SUBJECT_MAX = 120;
const BODY_MAX = 800;
const SHOWN_MAX = 2000;

const WORD = /[\p{L}\p{N}]+/gu;

/** Facts for the model. The address is not one of them: it is already on the send. */
export interface ProviderEmailFacts {
  askedStart: string | null;
  /** The message the parent approved, including the address on its own line. */
  shown: string;
  language: string | null;
  /** The parent's latest words. When set, the email is written in that language. */
  parentWords?: string | null;
  /** What the page wrote. The gate uses it. It is not shown to the model. */
  pageWritten: readonly string[];
}

export type ProviderEmailFailure = 'no_client' | 'skill_unavailable' | 'model_failed' | 'unusable';

export type ProviderEmailDraft =
  | { ok: true; subject: string; body: string }
  | { ok: false; reason: ProviderEmailFailure };

export interface ProviderEmailWriter {
  write(facts: ProviderEmailFacts): Promise<ProviderEmailDraft>;
}

export interface ProviderEmailSend {
  familyId: string;
  actorUserId: string;
  offerId: string;
  to: string;
  subject: string;
  body: string;
}

export interface ProviderEmailAsk {
  address: string;
  messageId: string;
  shown: string;
}

/**
 * The address as it is stored and hashed: trimmed, lower case, one plain address, and
 * nothing else. A draft is not read here. Whether text carries an address is
 * {@link contactsOutside}.
 */
export function normalizeProviderEmail(raw: string): string | null {
  const address = raw.trim().toLowerCase();
  if (address.length === 0 || address.length > 200 || /\s/u.test(address)) return null;
  const at = address.indexOf('@');
  if (at <= 0 || address.indexOf('@', at + 1) !== -1) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!/^[a-z0-9._%+-]+$/.test(local) || !/^[a-z0-9.-]+$/.test(domain)) return null;
  const labels = domain.split('.');
  const tld = labels.at(-1) ?? '';
  if (
    labels.length < 2 ||
    labels.some((label) => label.length === 0 || label.startsWith('-') || label.endsWith('-')) ||
    tld.length < 2 ||
    !/^[a-z]+$/.test(tld)
  ) {
    return null;
  }
  if (!contactsOutside(address, []).includes('email')) return null;
  return address;
}

export function providerEmailHash(address: string): string {
  return createHash('sha256').update(address).digest('hex');
}

/** The page's host, and the host of the registration link, when Hale can read them. */
export function providerEmailKnownHosts(plan: {
  providerHost: string | null;
  registrationUrl: string;
}): string[] {
  const hosts = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const host = raw?.trim().toLowerCase().replace(/\.$/, '') ?? '';
    if (!host) return;
    hosts.add(host);
    for (const alias of signupProviderHostAliases(host)) hosts.add(alias);
  };
  add(plan.providerHost);
  try {
    add(new URL(plan.registrationUrl).hostname);
  } catch {
    // An unreadable link adds no host. The page host still can.
  }
  return [...hosts];
}

function hostUnder(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`);
}

/**
 * The provider's own registrable domain. A shared signup platform's domain is the
 * platform's, not the provider's, so it is not a domain an address may sit on.
 */
function providerOwnDomain(host: string): string | null {
  const domain = ownRegistrableDomain(host);
  if (!domain) return null;
  const name = domain.split('.')[0] ?? '';
  if ((REGISTRATION_PLATFORM_HOST_MARKERS as readonly string[]).includes(name)) return null;
  return domain;
}

/**
 * True when the address is on a known host, under that host, or on the provider's own
 * registrable domain (and under it). A shared platform never counts as that domain.
 */
export function providerEmailAllowed(email: string, knownHosts: readonly string[]): boolean {
  const address = normalizeProviderEmail(email);
  if (!address) return false;
  const domain = address.slice(address.indexOf('@') + 1);
  for (const host of knownHosts) {
    const known = host.trim().toLowerCase().replace(/\.$/, '');
    if (!known) continue;
    if (hostUnder(domain, known)) return true;
    const own = providerOwnDomain(known);
    if (own && hostUnder(domain, own)) return true;
  }
  return false;
}

/** The one address Hale may offer. Zero, or more than one, offers none. */
export function oneAllowedProviderEmail(
  choices: readonly { provider_email?: string | null }[],
  knownHosts: readonly string[],
): string | null {
  const allowed = new Set<string>();
  for (const choice of choices) {
    const address = normalizeProviderEmail(choice.provider_email ?? '');
    if (address && providerEmailAllowed(address, knownHosts)) allowed.add(address);
  }
  if (allowed.size !== 1) return null;
  return [...allowed][0] ?? null;
}

/** The reply the parent sees: the model's words, then the exact address on its own line. */
export function providerEmailAskBody(text: string, address: string): string {
  return `${text}\n${address}`;
}

export function readProviderEmailAsk(availability: unknown): ProviderEmailAsk | null {
  if (!availability || typeof availability !== 'object') return null;
  const record = (availability as { providerEmailAsk?: unknown }).providerEmailAsk;
  if (!record || typeof record !== 'object') return null;
  const ask = record as { address?: unknown; messageId?: unknown; shown?: unknown };
  if (typeof ask.address !== 'string' || typeof ask.messageId !== 'string') return null;
  if (typeof ask.shown !== 'string') return null;
  const address = normalizeProviderEmail(ask.address);
  if (!address || ask.messageId.length === 0 || ask.shown.length === 0) return null;
  if (!ask.shown.toLowerCase().includes(address)) return null;
  return { address, messageId: ask.messageId, shown: ask.shown };
}

/** Strings the page wrote that a draft must not carry unless the parent was shown them. */
export function pageWrittenOn(choices: readonly SiteChoice[]): string[] {
  const out: string[] = [];
  for (const choice of choices) {
    for (const part of [choice.label, choice.billing_note, choice.starts_at, choice.id]) {
      if (typeof part !== 'string') continue;
      const trimmed = part.trim();
      if (!trimmed || normalizeProviderEmail(trimmed)) continue;
      const words = foldWords(trimmed).match(WORD) ?? [];
      const specific = words.length >= 2 || words.some((word) => [...word].length >= 4);
      if (specific) out.push(trimmed);
    }
    const email = choice.provider_email ? normalizeProviderEmail(choice.provider_email) : null;
    if (email) out.push(email);
  }
  return out;
}

/** Why a draft cannot be sent. Empty means it can. The reasons name no page text. */
export function providerEmailViolations(
  draft: { subject: string; body: string },
  facts: ProviderEmailFacts,
): string[] {
  const out: string[] = [];
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (!subject) out.push('empty subject');
  if (!body) out.push('empty body');
  if (subject.length > SUBJECT_MAX) out.push('subject too long');
  if (body.length > BODY_MAX) out.push('body too long');
  if (hasGarbledText(subject) || hasGarbledText(body)) out.push('garbled');
  if (hasLinkShape(subject) || hasLinkShape(body)) out.push('a link');
  if (contactsOutside(`${subject}\n${body}`, []).includes('email')) out.push('an address');
  const draftText = `${subject}\n${body}`;
  const asked = facts.askedStart ? foldWords(facts.askedStart) : null;
  let pageWords = false;
  for (const written of facts.pageWritten) {
    if (normalizeProviderEmail(written)) continue;
    if (asked && foldWords(written) === asked) continue;
    if (quotesParentWords(facts.shown, written)) continue;
    if (quotesParentWords(draftText, written)) pageWords = true;
  }
  if (pageWords) out.push('page words');
  return out;
}

export function providerEmailUserMessage(
  facts: ProviderEmailFacts,
  violation: string | null,
): string {
  const words = facts.parentWords?.trim() ?? '';
  return JSON.stringify({
    facts: {
      askedStart: facts.askedStart,
      shown: facts.shown,
      language: words ? null : facts.language,
      ...(words ? { parentWords: words.slice(0, 1600) } : {}),
    },
    violation,
  });
}

const draftSchema = z.object({ subject: z.string(), body: z.string() }).strict();
const TOOL_SCHEMA = {
  type: 'object',
  properties: { subject: { type: 'string' }, body: { type: 'string' } },
  required: ['subject', 'body'],
  additionalProperties: false,
} as const;

function className(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

/** `client` is a resolver: a missing key is unwritten, never a throw. */
export function createProviderEmailWriter(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): ProviderEmailWriter {
  return {
    async write(facts) {
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch (err) {
        console.info({ reason: 'no_client', detail: className(err) }, 'provider email: not sent');
        return { ok: false, reason: 'no_client' };
      }
      if (!resolved) {
        console.info({ reason: 'no_client' }, 'provider email: not sent');
        return { ok: false, reason: 'no_client' };
      }
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill(SIGNUP_PROVIDER_EMAIL_SKILL);
      } catch (err) {
        console.info(
          { reason: 'skill_unavailable', detail: className(err) },
          'provider email: not sent',
        );
        return { ok: false, reason: 'skill_unavailable' };
      }
      let note: string | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { value } = await forceToolJson({
            client: resolved,
            lane: pickLane(skill.meta.task),
            system: skill.instructions,
            userMessage: providerEmailUserMessage(facts, note),
            toolName: SIGNUP_PROVIDER_EMAIL_TOOL,
            toolDescription: 'Write the subject and body of the email to the provider.',
            inputJsonSchema: TOOL_SCHEMA,
            schema: draftSchema,
            maxTokens: SIGNUP_PROVIDER_EMAIL_MAX_TOKENS,
          });
          const subject = value.subject.trim();
          const body = value.body.trim();
          const violations = providerEmailViolations({ subject, body }, facts);
          if (violations.length === 0) return { ok: true, subject, body };
          note = violations.join('; ');
        } catch (err) {
          console.info(
            { reason: 'model_failed', detail: className(err) },
            'provider email: not sent',
          );
          return { ok: false, reason: 'model_failed' };
        }
      }
      console.info({ reason: 'unusable' }, 'provider email: not sent');
      return { ok: false, reason: 'unusable' };
    },
  };
}

export async function anchoredAskMessageId(
  database: Database,
  input: { offerId: string; familyId: string },
): Promise<string | null> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({ id: offers.lastAskedMessageId })
    .from(offers)
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)))
    .limit(1);
  return row?.id ?? null;
}

async function rememberProviderEmailAsk(
  database: Database,
  input: { offerId: string; familyId: string; address: string; messageId: string; shown: string },
): Promise<void> {
  if (input.shown.length > SHOWN_MAX || !input.shown.toLowerCase().includes(input.address)) {
    await pageOps(database, {
      site: 'provider_email_unwritten',
      facts: { reason: 'address_unbound' },
      ref: input.offerId,
    });
    return;
  }
  const payload = JSON.stringify({
    address: input.address,
    messageId: input.messageId,
    shown: input.shown,
  });
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      planAvailability: sql`jsonb_set(
        coalesce(${offers.planAvailability}, '{}'::jsonb),
        '{providerEmailAsk}',
        ${payload}::jsonb,
        true
      )`,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        sql`${offers.planAvailability}->>'kind' = 'options_mismatch'`,
      ),
    );
}

/**
 * Records the address on the offer only after the ask's send is known to have gone, so a
 * yes can be bound to that message and to no other.
 */
export function providerEmailAskStamp(
  database: Database,
  input: {
    base: SendStamp;
    offerId: string;
    familyId: string;
    address: string;
    shown: string;
  },
): SendStamp {
  return async () => {
    const keep = await input.base();
    return async (channelMessageId) => {
      const outcome = await keep(channelMessageId);
      if (outcome === 'stamped') {
        try {
          await rememberProviderEmailAsk(database, {
            offerId: input.offerId,
            familyId: input.familyId,
            address: input.address,
            messageId: channelMessageId,
            shown: input.shown,
          });
        } catch (err) {
          console.error(
            { err: err instanceof Error ? err.name : 'unknown' },
            'provider email ask: not stored',
          );
          await pageOps(database, {
            site: 'provider_email_unwritten',
            facts: { reason: 'address_unbound' },
            ref: input.offerId,
          });
        }
      }
      return outcome;
    };
  };
}

interface YesRow {
  recipientHash?: unknown;
  askMessageId?: unknown;
  messageId?: unknown;
}

function yesBinds(after: unknown, hash: string, askMessageId: string): boolean {
  if (!after || typeof after !== 'object') return false;
  const row = after as YesRow;
  return (
    row.recipientHash === hash &&
    row.askMessageId === askMessageId &&
    typeof row.messageId === 'string' &&
    row.messageId.length > 0
  );
}

/**
 * Sends only when `to` is the address stored on the ask the parent just answered, the
 * domain still matches, and the latest yes row hashes that same address. Anything else
 * pages #ops and sends nothing.
 */
export async function deliverProviderEmail(
  database: Database,
  payload: ProviderEmailSend,
  send: (email: { to: string; subject: string; body: string }) => Promise<void>,
): Promise<'sent' | 'unbound'> {
  const refuse = async (): Promise<'unbound'> => {
    await pageOps(database, {
      site: 'provider_email_unwritten',
      facts: { reason: 'address_unbound' },
      ref: payload.offerId,
    });
    return 'unbound';
  };
  const offers = schema.authorizedSignupOffers;
  const [offer] = await database
    .select({
      availability: offers.planAvailability,
      lastAskedMessageId: offers.lastAskedMessageId,
      providerHost: offers.providerHost,
      registrationUrl: offers.registrationUrl,
    })
    .from(offers)
    .where(and(eq(offers.id, payload.offerId), eq(offers.familyId, payload.familyId)))
    .limit(1);
  const ask = offer ? readProviderEmailAsk(offer.availability) : null;
  const to = normalizeProviderEmail(payload.to);
  if (!offer || !ask || !to || to !== ask.address || ask.messageId !== offer.lastAskedMessageId) {
    return refuse();
  }
  const known = providerEmailKnownHosts({
    providerHost: offer.providerHost,
    registrationUrl: offer.registrationUrl,
  });
  if (!providerEmailAllowed(ask.address, known)) return refuse();
  const [yes] = await database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, payload.familyId),
        eq(schema.auditLog.targetId, payload.offerId),
        eq(schema.auditLog.actionTaken, 'authorized_signup_step'),
        sql`${schema.auditLog.after}->>'step' = 'provider_email_yes'`,
      ),
    )
    .orderBy(desc(schema.auditLog.occurredAt))
    .limit(1);
  if (!yes || !yesBinds(yes.after, providerEmailHash(ask.address), ask.messageId)) return refuse();
  await send({ to: ask.address, subject: payload.subject, body: payload.body });
  return 'sent';
}

/**
 * The production sender: the gate, then the parent's Gmail. A `to` that is not the
 * approved address never reaches Gmail.
 */
export function bindProviderEmailSender(
  database: Database,
  send: (
    email: { to: string; subject: string; body: string },
    who: { familyId: string; actorUserId: string },
  ) => Promise<void>,
): (input: ProviderEmailSend) => Promise<'sent' | 'unbound'> {
  return (payload) =>
    deliverProviderEmail(database, payload, (email) =>
      send(email, { familyId: payload.familyId, actorUserId: payload.actorUserId }),
    );
}
