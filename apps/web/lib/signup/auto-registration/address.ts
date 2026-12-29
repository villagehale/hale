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
  /** The selected option's visible label, or the control's own value. */
  regionValue: string | null;
  /**
   * The selected option's value attribute, when the page set one. A province
   * code lives here when the visible label is the full name.
   */
  regionOptionValue?: string | null;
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
  if (
    (fields.regionValue?.trim() || fields.regionOptionValue?.trim()) &&
    !regionSelectionMatches(fields, profile.region)
  ) {
    return 'mismatch';
  }
  return 'ok';
}

/**
 * The preselected region matches when the stored region is the visible label
 * or the selected option's own value. Only those two page strings are compared.
 */
function regionSelectionMatches(fields: AddressFields, region: string | null): boolean {
  if (fields.regionValue?.trim() && matchesProfileText(fields.regionValue, region)) return true;
  if (fields.regionOptionValue?.trim() && matchesProfileText(fields.regionOptionValue, region)) {
    return true;
  }
  return false;
}

/** The only strings the runner may type into an address control. A street is the stored one, or nothing. */
export function profileFillText(
  kind: AddressKind,
  profile: ParentAddress,
  options: readonly string[],
): string | null {
  if (kind === 'street') return profile.street?.trim() || null;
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

/** The selected option's value attribute. Empty when the page set none. */
function selectedOptionValue(inner: string): string | null {
  for (const match of inner.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const attrs = match[1] ?? '';
    if (!/\bselected\b/i.test(attrs)) continue;
    const value = attrs.match(/\bvalue\s*=\s*["']([^"']*)["']/i)?.[1]?.trim() ?? '';
    return value || null;
  }
  return null;
}

export type AddressLabelKind = AddressKind | 'other';

/** One control, as the model labeled it. `other` is not an address. */
export interface AddressLabel {
  id: string;
  kind: AddressLabelKind;
}

/**
 * A form control lifted off the page. The name and the options are the page's
 * own text. Which kind it is comes from the model, not from a word list.
 */
export interface PageControl {
  id: string;
  name: string;
  required: boolean;
  options: string[];
  value: string | null;
  /** The selected option's value attribute. Absent on an input. */
  optionValue: string | null;
}

export interface AddressRead {
  fields: AddressFields;
  streetRequired: boolean;
  complete: boolean;
}

/** The model reads these. A missing label is an incomplete read: nothing is guessed. */
export type AddressClassifier = (
  controls: readonly Pick<PageControl, 'id' | 'name' | 'required' | 'options'>[],
) => Promise<AddressLabel[] | null>;

const SKIPPED_INPUT = new Set(['hidden', 'submit', 'button', 'image', 'file', 'checkbox', 'radio']);

const ATTR_NAME = /\bname\s*=\s*["']([^"']*)["']/i;
const ATTR_ARIA_LABEL = /\baria-label\s*=\s*["']([^"']*)["']/i;
const ATTR_PLACEHOLDER = /\bplaceholder\s*=\s*["']([^"']*)["']/i;
const ATTR_ID = /\bid\s*=\s*["']([^"']*)["']/i;
const ATTR_TYPE = /\btype\s*=\s*["']([^"']*)["']/i;
const ATTR_VALUE = /\bvalue\s*=\s*["']([^"']*)["']/i;
const ATTR_ARIA_REQUIRED = /\baria-required\s*=\s*["']([^"']*)["']/i;

function attr(attrs: string, pattern: RegExp): string {
  return attrs.match(pattern)?.[1]?.trim() ?? '';
}

function controlName(attrs: string): string {
  return (
    attr(attrs, ATTR_NAME) ||
    attr(attrs, ATTR_ARIA_LABEL) ||
    attr(attrs, ATTR_PLACEHOLDER) ||
    attr(attrs, ATTR_ID)
  );
}

function isRequired(attrs: string): boolean {
  return /\brequired\b/i.test(attrs) || attr(attrs, ATTR_ARIA_REQUIRED) === 'true';
}

/**
 * Inputs and selects on the page, in source order, with ids the model can
 * point at. Hidden, button, and checkbox inputs are not address controls.
 */
export function readPageControls(html: string): PageControl[] {
  const found: { at: number; control: Omit<PageControl, 'id'> }[] = [];
  for (const match of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const attrs = match[1] ?? '';
    found.push({
      at: match.index ?? 0,
      control: {
        name: controlName(attrs),
        required: isRequired(attrs),
        options: optionTexts(match[2] ?? ''),
        value: selectedText(match[2] ?? ''),
        optionValue: selectedOptionValue(match[2] ?? ''),
      },
    });
  }
  for (const match of html.matchAll(/<(input|textarea)\b([^>]*)>/gi)) {
    const attrs = match[2] ?? '';
    const type = attr(attrs, ATTR_TYPE).toLowerCase();
    if (SKIPPED_INPUT.has(type)) continue;
    const value = attr(attrs, ATTR_VALUE);
    found.push({
      at: match.index ?? 0,
      control: {
        name: controlName(attrs),
        required: isRequired(attrs),
        options: [],
        value: value || null,
        optionValue: null,
      },
    });
  }
  found.sort((a, b) => a.at - b.at);
  return found.map((item, index) => ({ id: `c${index}`, ...item.control }));
}

export function addressKindOf(kind: AddressLabelKind | undefined): AddressKind | null {
  if (!kind || kind === 'other') return null;
  return kind;
}

/**
 * Country, region, and a required street, from labels the model already gave.
 * `complete` is false when any control has no label: the caller hands off.
 */
export function addressFieldsFrom(
  controls: readonly PageControl[],
  labels: readonly AddressLabel[],
): AddressRead {
  const kindOf = new Map(labels.map((label) => [label.id, label.kind]));
  const fields: AddressFields = {
    countryOptions: [],
    countryValue: null,
    regionOptions: [],
    regionValue: null,
    regionOptionValue: null,
  };
  let streetRequired = false;
  for (const control of controls) {
    const kind = addressKindOf(kindOf.get(control.id));
    if (kind === 'country') {
      fields.countryOptions.push(...control.options);
      if (control.value?.trim()) fields.countryValue = control.value;
    } else if (kind === 'region') {
      fields.regionOptions.push(...control.options);
      if (control.value?.trim()) fields.regionValue = control.value;
      if (control.optionValue?.trim()) fields.regionOptionValue = control.optionValue;
    } else if (kind === 'street' && control.required) {
      streetRequired = true;
    }
  }
  return {
    fields,
    streetRequired,
    complete: controls.every((control) => kindOf.has(control.id)),
  };
}
