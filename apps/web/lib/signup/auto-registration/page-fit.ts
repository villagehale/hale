import { randomBytes } from 'node:crypto';
import type { BusyInterval } from '../types';
import { type DryRunIdentity, type IdentityField, identityFields } from './identity';

/**
 * What a registration page is asking for, beyond the named identity fields.
 * The page's own labels are data. A parent's message is never read here.
 */

export interface PageFieldAsk {
  key: string;
  label: string;
}

export interface UsernameRule {
  lettersAndNumbers: boolean;
  notEmail: boolean;
  minLength: number | null;
  maxLength: number | null;
}

export interface ClassSession {
  label: string;
  startsAt: string;
  endsAt: string;
  minAge: number | null;
  maxAge: number | null;
  priceCents: number | null;
}

export interface Schedulable {
  label: string;
  startsAt: string;
  endsAt: string;
  minAge?: number | null;
  maxAge?: number | null;
}

const MEMORY_KEYS = new Set([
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
]);

export function isSiteTermsLabel(label: string): boolean {
  return /\b(terms|privacy|conditions)\b/i.test(label);
}

export function siteTermsLabels(html: string): string[] {
  const found: string[] = [];
  for (const label of checkboxLabels(html)) {
    if (!isSiteTermsLabel(label) || found.includes(label)) continue;
    found.push(label);
  }
  return found;
}

export function pageFieldGaps(
  html: string,
  known: Readonly<Record<string, string>>,
): PageFieldAsk[] {
  const gaps: PageFieldAsk[] = [];
  const seen = new Set<string>();
  for (const control of requiredControls(html)) {
    if (control.kind === 'password' || control.kind === 'hidden' || control.kind === 'submit') {
      continue;
    }
    if (control.kind === 'checkbox' && isSiteTermsLabel(control.label)) continue;
    if (/waiver|liability|photo/i.test(control.label)) continue;
    if (/user\s*name/i.test(control.label)) continue;
    if (control.name === 'class_session' || /class_session/i.test(control.name)) continue;
    const key = fieldKey(control.label, control.context);
    if (!key || MEMORY_KEYS.has(key) || seen.has(key)) continue;
    if (known[key]?.trim()) continue;
    seen.add(key);
    gaps.push({ key, label: askLabel(control.label, control.context) });
  }
  return gaps;
}

export function fieldKey(label: string, context: string): string {
  const around = `${label} ${context}`;
  if (/\bgender\b/i.test(label)) {
    if (/child|participant|camper/i.test(around) && !/parent|guardian/i.test(around)) {
      return 'child_gender';
    }
    if (/parent|guardian/i.test(around) || /^gender$/i.test(label.trim())) return 'parent_gender';
  }
  const mapped = memoryKeyFor(label);
  if (mapped) return mapped;
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  return slug || 'field';
}

export function readUsernameRule(html: string): UsernameRule | null {
  const at = html.search(/user\s*name/i);
  if (at < 0) return null;
  return ruleFromText(visible(html.slice(Math.max(0, at - 80), at + 500)));
}

export function ruleFromText(text: string): UsernameRule {
  const min = text.match(/at least\s+(\d+)/i);
  const max = text.match(/(?:no more than|maximum of|up to|at most)\s+(\d+)/i);
  const lettersAndNumbers = /letters?\s+and\s+numbers?/i.test(text);
  return {
    lettersAndNumbers,
    notEmail: lettersAndNumbers || !/\bemail\b/i.test(text),
    minLength: min?.[1] ? Number(min[1]) : null,
    maxLength: max?.[1] ? Number(max[1]) : null,
  };
}

export function usernameFits(username: string, rule: UsernameRule): boolean {
  const value = username.trim();
  if (!value) return false;
  if (rule.notEmail && value.includes('@')) return false;
  if (rule.lettersAndNumbers && !(/[a-z]/i.test(value) && /\d/.test(value))) return false;
  if (rule.minLength !== null && value.length < rule.minLength) return false;
  if (rule.maxLength !== null && value.length > rule.maxLength) return false;
  return true;
}

export function generateSiteUsername(input: {
  firstName: string;
  lastName: string;
  rule: UsernameRule;
  random?: (bytes: number) => Buffer;
}): string {
  const random = input.random ?? randomBytes;
  const letters =
    `${input.firstName}${input.lastName}`.toLowerCase().replace(/[^a-z]/g, '') || 'parent';
  const bytes = random(4);
  const digits = String((bytes.length >= 4 ? bytes.readUInt32BE(0) : 0) % 10000).padStart(4, '0');
  let name = `${letters}${digits}`;
  if (input.rule.maxLength !== null && name.length > input.rule.maxLength) {
    const room = Math.max(input.rule.maxLength - 1, 1);
    name = `${letters.slice(0, room)}${digits}`.slice(0, input.rule.maxLength);
    if (!/[a-z]/i.test(name)) name = `p${name}`.slice(0, input.rule.maxLength);
    if (!/\d/.test(name) && name.length > 0) {
      name = `${name.slice(0, name.length - 1)}1`;
    }
  }
  if (input.rule.minLength !== null && name.length < input.rule.minLength) {
    name = name.padEnd(input.rule.minLength, '0');
  }
  return name;
}

/** A generated username when the site's rule rejects the email. Null keeps the email. */
export function accountUsernameFor(input: {
  email: string | null;
  parentName: string | null;
  html: string;
  random?: (bytes: number) => Buffer;
}): string | null {
  const email = input.email?.trim() ?? '';
  const rule = readUsernameRule(input.html);
  if (!rule || (email && usernameFits(email, rule))) return null;
  const [first, ...rest] = (input.parentName ?? '').trim().split(/\s+/);
  return generateSiteUsername({
    firstName: first ?? '',
    lastName: rest.join(''),
    rule,
    random: input.random,
  });
}

export function readClassSessions(html: string): ClassSession[] {
  const sessions: ClassSession[] = [];
  const parts = html.split(/<li\b[^>]*\bclass\s*=\s*["'][^"']*\bsession\b[^"']*["'][^>]*>/i);
  for (const part of parts.slice(1)) {
    const block = part.split(/<\/li>/i)[0] ?? '';
    const name = block.match(/<span\b[^>]*\bclass\s*=\s*["']name["'][^>]*>([\s\S]*?)<\/span>/i);
    const ages = block.match(/ages?\s+(\d+)\s*[-–]\s*(\d+)/i);
    const times = [...block.matchAll(/\bdatetime\s*=\s*["']([^"']+)["']/gi)].map(
      (match) => match[1] ?? '',
    );
    const price = block.match(/\bdata-price-cents\s*=\s*["'](\d+)["']/i);
    const label = visible(name?.[1] ?? '');
    const startsAt = times[0];
    const endsAt = times[1];
    if (!label || !startsAt || !endsAt) continue;
    sessions.push({
      label,
      startsAt,
      endsAt,
      minAge: ages?.[1] ? Number(ages[1]) : null,
      maxAge: ages?.[2] ? Number(ages[2]) : null,
      priceCents: price?.[1] ? Number(price[1]) : null,
    });
  }
  return sessions;
}

export function ageInYears(dob: string, now: Date): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  let age = now.getUTCFullYear() - year;
  const before =
    now.getUTCMonth() + 1 < month || (now.getUTCMonth() + 1 === month && now.getUTCDate() < day);
  if (before) age -= 1;
  return age;
}

/** The session that best fits the child's age and the family's calendar. One, when any exist. */
export function pickBestSession<T extends Schedulable>(
  sessions: readonly T[],
  input: { childDob: string | null; busy: readonly BusyInterval[]; now: Date },
): T | null {
  const open = sessions.filter((session) => !('full' in session && session.full === true));
  if (open.length === 0) return null;
  const age = input.childDob ? ageInYears(input.childDob, input.now) : null;
  const ranked = [...open].sort((a, b) => {
    const delta = score(b, age, input.busy) - score(a, age, input.busy);
    if (delta !== 0) return delta;
    const start = a.startsAt.localeCompare(b.startsAt);
    if (start !== 0) return start;
    return a.label.localeCompare(b.label);
  });
  return ranked[0] ?? null;
}

export type DryRunGap =
  | { kind: 'terms' }
  | { kind: 'username' }
  | { kind: 'session' }
  | { kind: 'ask'; key: string; label: string };

export function classifyDryRunGap(detail: string): DryRunGap {
  const text = detail.trim();
  if (/user\s*name|username/i.test(text)) return { kind: 'username' };
  if (/\b(terms|privacy|conditions)\b/i.test(text)) return { kind: 'terms' };
  if (/class_session|choose a (class|session)|select a (class|session)/i.test(text)) {
    return { kind: 'session' };
  }
  const key = fieldKey(text, text);
  return { kind: 'ask', key, label: text || key };
}

export interface RegistrationFieldInput {
  html?: string | null;
  busy?: readonly BusyInterval[];
  now?: Date;
  answers?: Readonly<Record<string, string>>;
  username?: string | null;
  random?: (bytes: number) => Buffer;
}

/** Identity fields plus the page's terms boxes, username, and chosen session. */
export function registrationFields(
  identity: DryRunIdentity,
  input: RegistrationFieldInput = {},
): IdentityField[] {
  const fields = identityFields(identity);
  if (identity.parent.gender) {
    fields.push({ kind: 'radio', name: 'parent_gender', value: identity.parent.gender });
  }
  for (const [key, value] of Object.entries(input.answers ?? {})) {
    if (!value.trim() || fields.some((field) => field.name === key)) continue;
    fields.push({ kind: key.endsWith('gender') ? 'radio' : 'text', name: key, value });
  }
  const html = input.html ?? null;
  if (html && identity.waivers.terms) {
    for (const label of siteTermsLabels(html)) {
      fields.push({ kind: 'checkbox', name: label, value: 'yes' });
    }
  }
  const pinned = input.username ?? identity.account.username ?? null;
  if (html) {
    const rule = readUsernameRule(html);
    if (rule && !usernameFits(identity.account.email, rule)) {
      const username =
        pinned && usernameFits(pinned, rule)
          ? pinned
          : generateSiteUsername({
              firstName: identity.parent.firstName,
              lastName: identity.parent.lastName,
              rule,
              random: input.random,
            });
      fields.push({ kind: 'text', name: 'account_username', value: username });
    }
    const picked = pickBestSession(readClassSessions(html), {
      childDob: identity.child.dateOfBirth,
      busy: input.busy ?? [],
      now: input.now ?? new Date(),
    });
    if (picked) fields.push({ kind: 'text', name: 'class_session', value: picked.label });
  } else if (pinned && !fields.some((field) => field.name === 'account_username')) {
    fields.push({ kind: 'text', name: 'account_username', value: pinned });
  }
  return fields;
}

export interface DryRunCover {
  fields: IdentityField[];
  username: string | null;
  awaiting: string | null;
  siteTerms: boolean;
}

/** What a missing_field stop can be resumed with. An empty cover stays stopped. */
export function coverDryRunGap(input: {
  detail: string;
  identity: DryRunIdentity;
  html: string | null;
  busy: readonly BusyInterval[];
  now: Date;
  answers: Readonly<Record<string, string>>;
  heldUsername: string | null;
  random?: (bytes: number) => Buffer;
}): DryRunCover {
  const gap = classifyDryRunGap(input.detail);
  const empty: DryRunCover = { fields: [], username: null, awaiting: null, siteTerms: false };
  if (gap.kind === 'terms') {
    if (!input.identity.waivers.terms) return empty;
    const labels = input.html ? siteTermsLabels(input.html) : [];
    const names = labels.length > 0 ? labels : [input.detail.trim() || 'terms'];
    return {
      fields: names.map((name) => ({ kind: 'checkbox', name, value: 'yes' })),
      username: null,
      awaiting: null,
      siteTerms: true,
    };
  }
  if (gap.kind === 'username') {
    const rule = (input.html ? readUsernameRule(input.html) : null) ?? ruleFromText(input.detail);
    const existing = input.heldUsername ?? input.identity.account.username ?? null;
    const username =
      existing && usernameFits(existing, rule)
        ? existing
        : generateSiteUsername({
            firstName: input.identity.parent.firstName,
            lastName: input.identity.parent.lastName,
            rule,
            random: input.random,
          });
    return {
      fields: [{ kind: 'text', name: 'account_username', value: username }],
      username,
      awaiting: null,
      siteTerms: false,
    };
  }
  if (gap.kind === 'session') {
    const picked = input.html
      ? pickBestSession(readClassSessions(input.html), {
          childDob: input.identity.child.dateOfBirth,
          busy: input.busy,
          now: input.now,
        })
      : null;
    if (!picked) return empty;
    return {
      fields: [{ kind: 'text', name: 'class_session', value: picked.label }],
      username: null,
      awaiting: null,
      siteTerms: false,
    };
  }
  const stored =
    input.answers[gap.key]?.trim() ||
    (gap.key === 'parent_gender' ? input.identity.parent.gender?.trim() : '') ||
    '';
  if (!stored) return { ...empty, awaiting: gap.label };
  return {
    fields: [
      {
        kind: gap.key.endsWith('gender') ? 'radio' : 'text',
        name: gap.key,
        value: stored,
      },
    ],
    username: null,
    awaiting: null,
    siteTerms: false,
  };
}

function askLabel(label: string, context: string): string {
  if (/parent|guardian/i.test(context) && !/parent|guardian/i.test(label)) {
    return `Parent/guardian ${label}`;
  }
  return label;
}

function memoryKeyFor(label: string): string | null {
  const text = label.toLowerCase();
  if (/e-?mail/.test(text)) return 'parent_email';
  if (/phone|mobile/.test(text)) return 'parent_phone';
  if (/street|address line|\baddress\b/.test(text)) return 'street_address';
  if (/date of birth|birth date|\bdob\b/.test(text)) return 'child_dob';
  if (/first name/.test(text)) return 'parent_name';
  if (/last name/.test(text)) return 'parent_name';
  return null;
}

function checkboxLabels(html: string): string[] {
  const labels: string[] = [];
  for (const match of html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)) {
    const inner = match[1] ?? '';
    if (!/<input\b[^>]*\btype\s*=\s*["']checkbox["']/i.test(inner)) continue;
    const text = visible(inner);
    if (text) labels.push(text);
  }
  return labels;
}

interface PageControl {
  kind: string;
  label: string;
  name: string;
  context: string;
}

function requiredControls(html: string): PageControl[] {
  const byId = new Map<string, string>();
  for (const match of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
    const attrs = match[1] ?? '';
    const id = attrs.match(/\bfor\s*=\s*["']([^"']+)["']/i)?.[1];
    const text = visible(match[2] ?? '');
    if (id && text && !/<input\b/i.test(match[2] ?? '')) byId.set(id, text);
  }
  const controls: PageControl[] = [];
  const tag = /<(input|select|textarea)\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1>)/gi;
  for (const match of html.matchAll(tag)) {
    const kindName = (match[1] ?? '').toLowerCase();
    const attrs = match[2] ?? '';
    if (!/\brequired\b/i.test(attrs) && !/aria-required\s*=\s*["']true["']/i.test(attrs)) {
      continue;
    }
    const type = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? 'text';
    const kind = kindName === 'input' ? type : kindName;
    if (kind === 'checkbox' || kind === 'radio' || kind === 'password' || kind === 'hidden') {
      continue;
    }
    const id = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1] ?? '';
    const name = attrs.match(/\bname\s*=\s*["']([^"']+)["']/i)?.[1] ?? '';
    const at = match.index ?? 0;
    const context = visible(html.slice(Math.max(0, at - 500), at));
    const label = byId.get(id) || name || kind;
    if (!label.trim()) continue;
    controls.push({ kind, label, name, context });
  }
  return controls;
}

function visible(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function agesOf(session: Schedulable): { min: number | null; max: number | null } {
  if (session.minAge != null && session.maxAge != null) {
    return { min: session.minAge, max: session.maxAge };
  }
  const match = session.label.match(/ages?\s+(\d+)\s*[-–]\s*(\d+)/i);
  if (!match?.[1] || !match[2]) return { min: null, max: null };
  return { min: Number(match[1]), max: Number(match[2]) };
}

function ageFits(session: Schedulable, age: number | null): boolean {
  if (age === null) return true;
  const band = agesOf(session);
  if (band.min === null || band.max === null) return true;
  return age >= band.min && age <= band.max;
}

function overlaps(session: Schedulable, busy: readonly BusyInterval[]): boolean {
  const start = Date.parse(session.startsAt);
  const end = Date.parse(session.endsAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return true;
  return busy.some((block) => {
    const blockStart = Date.parse(block.startsAt);
    const blockEnd = Date.parse(block.endsAt);
    if (Number.isNaN(blockStart) || Number.isNaN(blockEnd)) return false;
    return start < blockEnd && end > blockStart;
  });
}

function score(session: Schedulable, age: number | null, busy: readonly BusyInterval[]): number {
  const start = Date.parse(session.startsAt);
  const end = Date.parse(session.endsAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return 0;
  let value = 1;
  const fits = ageFits(session, age);
  const band = agesOf(session);
  if (fits) value += 1000;
  else if (age !== null && band.min !== null && band.max !== null) {
    const mid = (band.min + band.max) / 2;
    value += Math.max(0, 50 - Math.abs(age - mid));
  }
  if (fits && age !== null && band.min !== null && band.max !== null) {
    const mid = (band.min + band.max) / 2;
    value += Math.max(0, 20 - Math.abs(age - mid));
  }
  if (!overlaps(session, busy)) value += 100;
  return value;
}
