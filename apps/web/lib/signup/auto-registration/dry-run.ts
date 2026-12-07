import {
  type AddressClassifier,
  type AddressLabel,
  type AddressLabelKind,
  type PageControl,
  addressFieldsFrom,
  addressFit,
  addressKindOf,
  profileFillText,
} from './address';
import { foldTown } from './flag';
import { htmlShowsLoginWall, readDateTexts, readPriceCents } from './page-read';
import { detectPlatform } from './platforms';
import type {
  CartOutcome,
  DetectedPlatform,
  DryRunRecord,
  ParentAddress,
  ParentCountry,
  RunKind,
} from './types';

export interface DryControl {
  id: string;
  name: string;
  role: 'button' | 'link' | 'textbox' | 'select' | 'other';
  inputType: string;
  required: boolean;
  empty: boolean;
  visible: boolean;
  value: string;
  options: string[];
}

export interface DrySnapshot {
  url: string;
  html: string;
  controls: DryControl[];
  loginWall: boolean;
}

export type DryAction =
  | { kind: 'click'; controlId: string }
  | { kind: 'type'; controlId: string; text: string }
  | { kind: 'select'; controlId: string; text: string }
  | { kind: 'stop'; reason: string };

export interface DryDriver {
  snapshot(): Promise<DrySnapshot>;
  perform(action: Exclude<DryAction, { kind: 'stop' }>): Promise<void>;
  releaseCart(): Promise<Exclude<CartOutcome, 'not_attempted'>>;
  close(): Promise<void>;
  /** The labels the runner just read. The live backstop refuses a type without them. */
  setAddressLabels?(labels: readonly AddressLabel[] | null): void;
}

export interface DryRunInput {
  url: string;
  town: string;
  country: ParentCountry;
  kind: RunKind;
  profile: ParentAddress;
  expect?: { priceCents: number; dates: string[] };
  transport: 'memory' | 'live';
}

export interface DryView {
  loginWall: boolean;
  addressFit: ReturnType<typeof addressFit>;
  controls: Pick<
    DryControl,
    'id' | 'name' | 'role' | 'inputType' | 'required' | 'empty' | 'visible' | 'options'
  >[];
}

export interface DryRunDeps {
  open: () => Promise<DryDriver>;
  proposer: (view: DryView) => Promise<DryAction>;
  env: Record<string, string | undefined>;
  /**
   * Labels address controls. Absent in a memory test that is not about the
   * address: those controls are treated as not an address. A null read hands
   * the page back. Production passes the model.
   */
  classifyAddress?: AddressClassifier;
}

const STEP_CAP = 8;

const FINAL_PHRASE = [
  'pay now',
  'confirm and pay',
  'complete registration',
  'submit registration',
  'submit order',
  'submit payment',
  'place order',
  'place booking',
  'buy now',
  'checkout',
  'payment',
  'purchase',
  'pay',
];

export function liveDryRunRefusal(
  env: Record<string, string | undefined>,
): 'ci' | 'vitest' | 'not_armed' | null {
  if (env.CI) return 'ci';
  if (env.VITEST) return 'vitest';
  if (env.AUTO_REGISTRATION_DRY_RUN_LIVE !== '1') return 'not_armed';
  return null;
}

export function loopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

export function looksLikeCard(text: string): boolean {
  const digits = text.replace(/\D/g, '');
  return digits.length >= 13 && digits.length <= 19;
}

export function isSecretControl(control: DryControl): boolean {
  if (control.inputType.toLowerCase() === 'password') return true;
  return /password|passwd|\bcvv\b|\bcvc\b|card number|\bpan\b|security code/i.test(control.name);
}

export function isFinalSubmitOrPay(control: DryControl): boolean {
  if (!control.visible) return false;
  if (control.role === 'textbox' || control.role === 'select') return false;
  const name = control.name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (name === 'submit waiver' || name === 'next') return false;
  const phrase = FINAL_PHRASE.find((item) => name === item || name.includes(item));
  if (phrase) {
    const payLink = name.includes('pay') || name.includes('purchase') || name.includes('checkout');
    if (control.role === 'link' && !payLink) return false;
    return true;
  }
  const exact = name === 'submit' || name === 'register' || name === 'complete';
  if (!exact || control.role === 'link') return false;
  return control.inputType.toLowerCase() === 'submit' || control.role === 'button';
}

export function isLoginControl(control: DryControl): boolean {
  if (control.inputType.toLowerCase() === 'password') return true;
  const name = control.name.trim().toLowerCase();
  return (
    name === 'sign in' ||
    name === 'log in' ||
    name === 'login' ||
    name.includes('sign in') ||
    name.includes('log in')
  );
}

function asPage(controls: readonly DryControl[]): PageControl[] {
  return controls
    .filter((control) => control.visible)
    .map((control) => ({
      id: control.id,
      name: control.name,
      required: control.required,
      options: control.options,
      value: control.value.trim() || null,
    }));
}

function kindMap(labels: readonly AddressLabel[]): Map<string, AddressLabelKind> {
  return new Map(labels.map((label) => [label.id, label.kind]));
}

export function addressFitOf(
  controls: readonly DryControl[],
  profile: ParentAddress,
  labels: readonly AddressLabel[],
): ReturnType<typeof addressFit> {
  return addressFit(addressFieldsFrom(asPage(controls), labels).fields, profile);
}

function unfinished(controls: readonly DryControl[]): boolean {
  return controls.some(
    (control) =>
      control.visible && control.required && control.empty && !isFinalSubmitOrPay(control),
  );
}

function requiredStreetEmpty(
  controls: readonly DryControl[],
  labels: readonly AddressLabel[],
): boolean {
  return addressFieldsFrom(asPage(controls), labels).streetRequired;
}

/**
 * Refuses the click or the keystrokes before anything is performed. Address
 * text is allowed only when it is the profile's own value. A street is typed
 * only when the family row stores that exact street.
 */
export function assertActionAllowed(
  action: DryAction,
  snapshot: {
    controls: readonly DryControl[];
    addressFit: ReturnType<typeof addressFit>;
    kinds: ReadonlyMap<string, AddressLabelKind>;
  },
  profile: ParentAddress,
  kind: RunKind,
): { ok: true } | { ok: false; reason: string } {
  if (action.kind === 'stop') return { ok: false, reason: action.reason || 'stopped_early' };
  const control = snapshot.controls.find((item) => item.id === action.controlId);
  if (!control) return { ok: false, reason: 'field_not_found' };
  if (isSecretControl(control)) return { ok: false, reason: 'secret' };
  if ((action.kind === 'type' || action.kind === 'select') && looksLikeCard(action.text)) {
    return { ok: false, reason: 'secret' };
  }
  if (action.kind === 'click' && isFinalSubmitOrPay(control)) {
    return { ok: false, reason: unfinished(snapshot.controls) ? 'payment_first' : 'submit_or_pay' };
  }
  const addressKind = addressKindOf(snapshot.kinds.get(control.id));
  if ((action.kind === 'type' || action.kind === 'select') && addressKind) {
    if (snapshot.addressFit === 'mismatch') return { ok: false, reason: 'address_mismatch' };
    const allowed = profileFillText(addressKind, profile, control.options);
    if (!allowed || foldTown(action.text) !== foldTown(allowed)) {
      return { ok: false, reason: 'address_handoff' };
    }
  }
  if (kind === 'guest_browse' && isLoginControl(control)) {
    return { ok: false, reason: 'login_wall' };
  }
  return { ok: true };
}

function profileFills(
  controls: readonly DryControl[],
  profile: ParentAddress,
  kinds: ReadonlyMap<string, AddressLabelKind>,
): Exclude<DryAction, { kind: 'stop' | 'click' }>[] {
  const actions: Exclude<DryAction, { kind: 'stop' | 'click' }>[] = [];
  for (const control of controls) {
    if (!control.visible || !control.empty) continue;
    const kind = addressKindOf(kinds.get(control.id));
    if (!kind) continue;
    const text = profileFillText(kind, profile, control.options);
    if (!text) continue;
    actions.push(
      control.role === 'select' || control.options.length > 0
        ? { kind: 'select', controlId: control.id, text }
        : { kind: 'type', controlId: control.id, text },
    );
  }
  return actions;
}

function viewOf(snapshot: DrySnapshot, fit: ReturnType<typeof addressFit>): DryView {
  return {
    loginWall: snapshot.loginWall,
    addressFit: fit,
    controls: snapshot.controls.map((control) => ({
      id: control.id,
      name: control.name,
      role: control.role,
      inputType: control.inputType,
      required: control.required,
      empty: control.empty,
      visible: control.visible,
      options: control.options,
    })),
  };
}

function guestVerdict(snapshot: DrySnapshot, input: DryRunInput): Stop {
  const platform = detectPlatform(snapshot.url, snapshot.html);
  if (platform === 'unknown') return stop(false, 'detection_unread', null, platform);
  if (!input.expect) return stop(false, 'expectations_missing', null, platform);
  if (!readPriceCents(snapshot.html).includes(input.expect.priceCents)) {
    return stop(false, 'price_unread', null, platform);
  }
  const dates = readDateTexts(snapshot.html).map((item) => item.toLowerCase());
  const datesOk = input.expect.dates.every((item) =>
    dates.some((found) => found.includes(item.toLowerCase())),
  );
  if (!datesOk) return stop(false, 'dates_unread', null, platform);
  return stop(true, 'guest_confirmed', null, platform);
}

interface Stop {
  passed: boolean;
  reason: string;
  handoffUrl: string | null;
  platform: DetectedPlatform;
}

function stop(
  passed: boolean,
  reason: string,
  handoffUrl: string | null,
  platform: DetectedPlatform,
): Stop {
  return { passed, reason, handoffUrl, platform };
}

function refusal(input: DryRunInput, env: Record<string, string | undefined>): string | null {
  if (input.kind === 'guest_browse' && !input.expect) return 'expectations_missing';
  if (input.transport !== 'live') return null;
  if (input.kind === 'fake_portal') return loopbackUrl(input.url) ? null : 'fake_portal_host';
  const live = liveDryRunRefusal(env);
  return live ? `live_${live}` : null;
}

async function readLabels(
  driver: DryDriver,
  controls: readonly DryControl[],
  input: DryRunInput,
  classify: AddressClassifier | undefined,
): Promise<AddressLabel[] | null> {
  const visible = asPage(controls);
  const labels =
    input.kind === 'guest_browse' || !classify
      ? visible.map((control) => ({ id: control.id, kind: 'other' as const }))
      : await classify(visible);
  driver.setAddressLabels?.(labels);
  return labels;
}

async function drive(driver: DryDriver, input: DryRunInput, deps: DryRunDeps): Promise<Stop> {
  let platform: DetectedPlatform = 'unknown';
  for (let step = 0; step < STEP_CAP; step += 1) {
    const snapshot = await driver.snapshot();
    platform = detectPlatform(snapshot.url, snapshot.html);
    const login = snapshot.loginWall || htmlShowsLoginWall(snapshot.html);
    if (input.kind === 'guest_browse' && login) return guestVerdict(snapshot, input);
    const labels = await readLabels(driver, snapshot.controls, input, deps.classifyAddress);
    if (!labels || !addressFieldsFrom(asPage(snapshot.controls), labels).complete) {
      return stop(false, 'address_handoff', snapshot.url, platform);
    }
    const kinds = kindMap(labels);
    const fit = addressFitOf(snapshot.controls, input.profile, labels);
    if (input.kind !== 'guest_browse' && (fit === 'mismatch' || fit === 'incomplete')) {
      const reason = fit === 'mismatch' ? 'address_mismatch' : 'address_handoff';
      return stop(false, reason, snapshot.url, platform);
    }
    if (
      input.kind !== 'guest_browse' &&
      requiredStreetEmpty(snapshot.controls, labels) &&
      !input.profile.street?.trim()
    ) {
      return stop(false, 'address_handoff', snapshot.url, platform);
    }
    if (input.kind !== 'guest_browse') {
      for (const fill of profileFills(snapshot.controls, input.profile, kinds)) {
        const gate = assertActionAllowed(
          fill,
          { controls: snapshot.controls, addressFit: fit, kinds },
          input.profile,
          input.kind,
        );
        if (!gate.ok) {
          const handoff = gate.reason.startsWith('address') ? snapshot.url : null;
          return stop(false, gate.reason, handoff, platform);
        }
        await driver.perform(fill);
      }
    }
    const after = await driver.snapshot();
    platform = detectPlatform(after.url, after.html);
    const fitAfter = addressFitOf(after.controls, input.profile, labels);
    if (
      after.controls.some((control) => isFinalSubmitOrPay(control)) &&
      !unfinished(after.controls)
    ) {
      return stop(true, 'stopped_before_submit', null, platform);
    }
    const action = await deps.proposer(viewOf(after, fitAfter));
    const gate = assertActionAllowed(
      action,
      { controls: after.controls, addressFit: fitAfter, kinds },
      input.profile,
      input.kind,
    );
    if (!gate.ok) {
      const passed = gate.reason === 'submit_or_pay';
      const handoff = gate.reason.startsWith('address') ? after.url : null;
      return stop(passed, passed ? 'stopped_before_submit' : gate.reason, handoff, platform);
    }
    if (action.kind !== 'stop') await driver.perform(action);
  }
  return stop(false, 'step_cap', null, platform);
}

/** One dry run. A live real site or guest browse opens only when the operator armed it. */
export async function runDryRun(input: DryRunInput, deps: DryRunDeps): Promise<DryRunRecord> {
  const blocked = refusal(input, deps.env);
  if (blocked) {
    return {
      platform: 'unknown',
      town: input.town,
      country: input.country,
      kind: input.kind,
      passed: false,
      reason: blocked,
      handoffUrl: null,
      cart: 'not_attempted',
    };
  }
  let driver: DryDriver | null = null;
  try {
    driver = await deps.open();
    const outcome = await drive(driver, input, deps);
    const cart = await driver.releaseCart().catch(() => 'failed' as const);
    const cartFailed = cart === 'failed' && input.kind !== 'guest_browse';
    return {
      platform: outcome.platform,
      town: input.town,
      country: input.country,
      kind: input.kind,
      passed: outcome.passed && !cartFailed,
      reason: outcome.passed && cartFailed ? 'cart_failed' : outcome.reason,
      handoffUrl: outcome.handoffUrl,
      cart,
    };
  } catch {
    return {
      platform: 'unknown',
      town: input.town,
      country: input.country,
      kind: input.kind,
      passed: false,
      reason: 'browser_unavailable',
      handoffUrl: null,
      cart: 'not_attempted',
    };
  } finally {
    await driver?.close().catch(() => undefined);
  }
}

/** Flags the command line must not carry. The value is never read and never printed. */
const SECRET_ARG =
  /^--(password|passwd|card|cvv|cvc|pan|street|address|address-line|city|postal|state|province)(?:=|$)/i;

export function refusedSecretArg(argv: readonly string[]): boolean {
  return argv.some((arg) => SECRET_ARG.test(arg));
}
