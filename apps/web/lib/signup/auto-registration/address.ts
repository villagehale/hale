import type { ParentAddress, ParentCountry } from './types';

export type AddressFit = 'absent' | 'ok' | 'mismatch' | 'incomplete';
export type AddressKind = 'country' | 'region' | 'locality' | 'postal' | 'street';

const COUNTRY_LABELS: Record<ParentCountry, readonly string[]> = {
  US: [
    'us',
    'usa',
    'u.s.',
    'u.s.a.',
    'united states',
    'united states of america',
    'états-unis',
    'etats-unis',
  ],
  CA: ['ca', 'can', 'canada'],
};

export function foldText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function addressControlKind(name: string): AddressKind | null {
  const text = foldText(name);
  if (!text) return null;
  if (/\b(street|address line|addr(?:ess)?)\b/.test(text) && !/\bemail\b/.test(text))
    return 'street';
  if (/\bcountry\b|\bpays\b/.test(text)) return 'country';
  if (/\b(state|province|region)\b/.test(text)) return 'region';
  if (/\b(city|town|locality)\b/.test(text)) return 'locality';
  if (/\b(postal|postcode|zip)\b/.test(text)) return 'postal';
  return null;
}

export function countryLabels(country: ParentCountry): readonly string[] {
  return COUNTRY_LABELS[country];
}

export function matchesCountry(value: string, country: ParentCountry): boolean {
  return countryLabels(country).includes(foldText(value));
}

export function matchesProfileText(value: string, profile: string | null): boolean {
  if (!profile?.trim()) return false;
  return foldText(value) === foldText(profile);
}

export interface AddressFields {
  countryOptions: string[];
  countryValue: string | null;
  regionOptions: string[];
  regionValue: string | null;
}

function optionMatches(options: readonly string[], matches: (value: string) => boolean): boolean {
  return options.some((option) => matches(option));
}

/**
 * Whether the page's country and region controls can hold this parent's own
 * address. Compared to the profile, not to a list of places. A field that
 * cannot hold it is a mismatch. A field we cannot compare, because the profile
 * has no country or region, is incomplete: nothing is guessed.
 */
export function addressFit(fields: AddressFields, profile: ParentAddress): AddressFit {
  const hasCountry = fields.countryOptions.length > 0 || Boolean(fields.countryValue?.trim());
  const hasRegion = fields.regionOptions.length > 0 || Boolean(fields.regionValue?.trim());
  if (!hasCountry && !hasRegion) return 'absent';
  if (hasCountry && !profile.country) return 'incomplete';
  if (hasRegion && fields.regionOptions.length > 0 && !profile.region?.trim()) return 'incomplete';
  if (fields.regionValue?.trim() && !profile.region?.trim()) return 'incomplete';
  const country = profile.country;
  if (
    country &&
    fields.countryOptions.length > 0 &&
    !optionMatches(fields.countryOptions, (option) => matchesCountry(option, country))
  ) {
    return 'mismatch';
  }
  if (country && fields.countryValue?.trim() && !matchesCountry(fields.countryValue, country)) {
    return 'mismatch';
  }
  if (
    profile.region?.trim() &&
    fields.regionOptions.length > 0 &&
    !optionMatches(fields.regionOptions, (option) => matchesProfileText(option, profile.region))
  ) {
    return 'mismatch';
  }
  if (fields.regionValue?.trim() && !matchesProfileText(fields.regionValue, profile.region)) {
    return 'mismatch';
  }
  return 'ok';
}

/** The only strings the runner may type into an address control. A street is never one of them. */
export function profileFillText(
  kind: AddressKind,
  profile: ParentAddress,
  options: readonly string[],
): string | null {
  if (kind === 'street') return null;
  if (kind === 'country') {
    if (!profile.country) return null;
    const fromOptions = options.find((option) =>
      matchesCountry(option, profile.country as ParentCountry),
    );
    if (fromOptions) return fromOptions;
    if (options.length > 0) return null;
    return profile.country === 'US' ? 'United States' : 'Canada';
  }
  const stored =
    kind === 'region' ? profile.region : kind === 'locality' ? profile.city : profile.postalCode;
  if (!stored?.trim()) return null;
  if (options.length === 0) return stored.trim();
  return options.find((option) => matchesProfileText(option, stored)) ?? null;
}

export interface HtmlAddressControl {
  name: string;
  required: boolean;
  options: string[];
  value: string | null;
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function selectBlocks(html: string): { attrs: string; inner: string }[] {
  const blocks: { attrs: string; inner: string }[] = [];
  for (const match of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    blocks.push({ attrs: match[1] ?? '', inner: match[2] ?? '' });
  }
  return blocks;
}

function optionTexts(inner: string): string[] {
  const texts: string[] = [];
  for (const match of inner.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = match[1] ?? '';
    const label = stripTags(match[2] ?? '');
    const value = attrs.match(/\bvalue\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() ?? '';
    if (label) texts.push(label);
    if (value && foldText(value) !== foldText(label)) texts.push(value);
  }
  return texts;
}

function selectedText(inner: string): string | null {
  for (const match of inner.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = match[1] ?? '';
    if (!/\bselected\b/i.test(attrs)) continue;
    const label = stripTags(match[2] ?? '');
    const value = attrs.match(/\bvalue\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() ?? '';
    return label || value || null;
  }
  return null;
}

function tagSignalsCountry(attrs: string): boolean {
  return /country|\bpays\b/i.test(attrs);
}

function tagSignalsRegion(attrs: string): boolean {
  return /\b(state|province|region)\b/i.test(attrs);
}

/**
 * Country and region controls on the registration page we just fetched.
 * Used before a browser starts. A later step is the dry-run runner's check.
 */
export function readAddressFields(html: string): AddressFields {
  const fields: AddressFields = {
    countryOptions: [],
    countryValue: null,
    regionOptions: [],
    regionValue: null,
  };
  for (const block of selectBlocks(html)) {
    const options = optionTexts(block.inner);
    const selected = selectedText(block.inner);
    if (tagSignalsCountry(block.attrs)) {
      fields.countryOptions.push(...options);
      if (selected) fields.countryValue = selected;
    } else if (tagSignalsRegion(block.attrs)) {
      fields.regionOptions.push(...options);
      if (selected) fields.regionValue = selected;
    }
  }
  for (const match of html.matchAll(/<input\b([^>]*)>/gi)) {
    const attrs = match[1] ?? '';
    const value = attrs.match(/\bvalue\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() ?? '';
    if (!value) continue;
    if (tagSignalsCountry(attrs)) fields.countryValue = value;
    else if (tagSignalsRegion(attrs)) fields.regionValue = value;
  }
  return fields;
}

/** A required street input on the page. The profile has no street, so this hands off. */
export function pageRequiresStreet(html: string): boolean {
  for (const match of html.matchAll(/<input\b([^>]*)>/gi)) {
    const attrs = match[1] ?? '';
    if (!/\brequired\b/i.test(attrs)) continue;
    const name =
      attrs.match(/\b(?:name|aria-label|placeholder)\s*=\s*["']([^"']*)["']/i)?.[1] ?? '';
    if (addressControlKind(name) === 'street') return true;
  }
  return false;
}
