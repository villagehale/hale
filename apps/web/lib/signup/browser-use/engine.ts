import { presentUntrusted } from '@hale/agent';
import { isEnabled } from '@hale/flags';
import { signupProviderHost, signupProviderHostAliases } from '../activenet-host';
import type { ActivationLinkRead } from '../auto-registration/activation-link';
import { withoutActivationLink } from '../auto-registration/activation-link';
import {
  type ActivationOpen,
  openResolvedActivationLink,
} from '../auto-registration/activation-open';
import { emptyCaptcha, noteCaptcha } from '../auto-registration/captcha';
import {
  activationFollowBindings,
  decideGeneratedSignIn,
  generatedSignInBindings,
  readOpenHttpsPage,
  storedGeneratedAccount,
} from '../auto-registration/generated-sign-in';
import type { ShareableSignupField } from '../consent';
import {
  PROVIDER_EMAIL_CODE_ALIAS,
  credentialFactAliases,
  credentialSecretBindings,
} from '../credentials/bindings';
import { providerAccountCreateEnabled } from '../credentials/flag';
import { LINK_SPEND_CEILING_CENTS, LinkApiError, type LinkCard } from '../link/client';
import type { SignupPaymentWallet } from '../link/wallet';
import { withPaymentHandoffBrowser } from '../payment-handoff/flag';
import type { SiteChoice, SiteFees } from '../site-choices';
import { takeoverLinkEnabled } from '../takeover/flag';
import type { SignupIdentity } from '../types';
import {
  type BrowserUseApi,
  BrowserUseApiError,
  type BrowserUseModel,
  type BrowserUseRunEvent,
  type BrowserUseRunRequest,
  type BrowserUseRunStatus,
  CaptchaSolverNotOff,
  TERMINAL_RUN_STATUSES,
} from './client';
import { browserUseRecordEnabled, browserUseSignupHardeningEnabled } from './flag';
import { CHECKOUT_KEEP_ALIVE_SECONDS, parentTakesOverLiveView } from './keep-alive';
import { liveViewUrl } from './live-view';
import {
  BROWSER_USE_CONFIRMATION_OUTPUT_SCHEMA,
  BROWSER_USE_PAYMENT_OUTPUT_SCHEMA,
  BROWSER_USE_SIGNUP_OUTPUT_SCHEMA,
  type BrowserUseSignupDetail,
  type BrowserUseSignupOutcome,
  cardAllowedDomains,
  parseConfirmationOutput,
  parsePaymentOutput,
  parseSignupOutput,
  sameProviderHttpsUrl,
} from './outcome';
import type { PageWitnessPorts } from './page-witness';
import type { BrowserUsePlanResult } from './plan-engine';
import { noteBrowserUseRecording } from './recording';
import {
  emptySavedSignInWatch,
  noteSavedSignInEvent,
  watchingSavedSignIn,
  withSavedSignIn,
} from './saved-signin';
import { type ProviderSessionSeeder, holdsNothing, portalSessionOnly } from './seed';
import type { ProviderStorageState } from './vault';
import { signupRunModel } from './worker-model';

/**
 * T8 — drives a provider's real registration site with Browser Use Cloud
 * through the parent's saved sign-in. One generic agent task for every
 * provider, no per-site script. With a Stripe Link wallet the agent pays the
 * exact cart total after the parent approves in Link; without one, or when
 * approval times out, it stops at checkout and the parent pays on the live
 * browser this returns. A queue or timed open comes back as `rush`.
 *
 * Never sent: a password, a card number, `secretBindings` or a 1Password
 * vault. The Link connection id is the only payment input; Link issues the
 * one-time card. AgentMail is off. The browser keeps the cart alive for
 * `CHECKOUT_KEEP_ALIVE_SECONDS` after the run stops, which is the parent's
 * window to pay; provider cart holds are usually shorter, so the hold the page
 * states wins when it is shorter. That 15-minute timeout is always passed on
 * the run; omitting it would default to 120 seconds, and 14400 is the cap.
 */
export { CHECKOUT_KEEP_ALIVE_SECONDS, parentTakesOverLiveView } from './keep-alive';
export { signupRunModel };
export const DEFAULT_CART_HOLD_MINUTES = 10;
export const RUN_DEADLINE_MS = 10 * 60 * 1000;
export const POLL_INTERVAL_MS = 2000;
/** Per-run Browser Use spend cap. Independent of the payment env flag. */
export const SIGNUP_RUN_MAX_COST_USD = 3;
export const CONFIRMATION_RUN_MAX_COST_USD = 0.5;
const SEED_BROWSER_TIMEOUT_MINUTES = 5;
/** How often an unanswered question about a browser's captcha solver is asked. */
const SOLVER_READ_TRIES = 3;
/** How long a queued confirmation message may wait to dispatch. */
export const QUEUE_DISPATCH_DEADLINE_MS = 60 * 1000;

type PinnedModel = Pick<BrowserUseRunRequest, 'model'>;

/**
 * Flag-off pin: hosted DeepSeek V4.1 Flash (Barton's temporary launch
 * exception, 2026-12-15). Live signup, payment, plan, assisted, dry-run, and
 * session-resume runs use {@link signupRunModel}, which stays this id unless
 * `browser-use-signup-gemini-gcp` is exactly on. No modelParams are sent.
 */
export const SIGNUP_CHECK_MODEL = 'deepseek-v4.1-flash' as const satisfies BrowserUseModel;

/** The flag-off action pin. Live createRun calls use signupRunModel(). */
export const ACTION_MODEL: PinnedModel = {
  model: SIGNUP_CHECK_MODEL,
};

/** The flag-off check pin. A confirmation queue inherits the session's model. */
export const CHECK_MODEL: PinnedModel = {
  model: SIGNUP_CHECK_MODEL,
};

export const SIGNUP_SKILL = 'browser-use-signup';
/** Replaces the base skill's waiver, medical, and captcha limits. Loaded beside it so the cached signup eval still hashes the base skill alone. */
const FILL_SKILL = 'browser-use-signup-fill';
export const PAYMENT_SKILL = 'browser-use-payment';
export const CONTROL_SKILL = 'browser-use-control';
export const PAYMENT_RUN_MAX_COST_USD = 1;
export const LINK_POLL_INTERVAL_MS = 3000;
export const CONFIRMATION_SKILL = 'browser-use-confirmation';

export type BrowserUseEngineDetail =
  | BrowserUseSignupDetail
  | 'seed_unavailable'
  | 'seed_failed'
  /** The capture this run loaded was replaced before the login could be kept. */
  | 'capture_replaced'
  /** The saved session holds nothing for this portal, and the run has no login of its own. */
  | 'no_provider_session'
  | 'browser_unavailable'
  | 'run_failed'
  | 'run_cancelled'
  | 'timeout'
  | 'unreadable_output'
  | 'no_live_view'
  | 'payment_boundary'
  | 'charge_mismatch'
  | 'charge_unverified'
  /** Paid the right amount but no confirmation was captured: never reported as signed up. */
  | 'unconfirmed'
  | 'amount_changed'
  | 'payment_ceiling'
  | 'currency_unknown'
  | 'approval_timeout'
  | 'payment_denied'
  | 'payment_failed'
  | 'card_unavailable'
  | 'card_declined'
  | 'link_api_error'
  /** The browser said its captcha solver is off. The run was not let go on. */
  | 'captcha_solver'
  | 'api_error'
  /** No activation link could be read from the family's mailbox. */
  | 'activation_link_unread'
  /** The mailbox had no allowed activation link before the wait ended. */
  | 'activation_link_timeout'
  /** A link arrived on a host this run does not open. */
  | 'activation_link_refused'
  /** The allowed link was not opened in this browser. */
  | 'activation_link_unopened'
  /**
   * The mailbox held a staff-approval note and no activation link.
   * Not `approval_timeout`, which is a payment wait.
   */
  | 'pending_approval'
  /**
   * The same wait already held an approval. The run signs in with the
   * account it created. It is not a staff wait and not a payment wait.
   */
  | 'account_approved';

export interface BrowserUseSignupInput {
  /** Opaque id that labels the Browser Use profile. Never a name. */
  correlationId: string;
  /**
   * The family this run is for. A set PAYMENT_HANDOFF_FAMILIES reads off when this is absent.
   */
  familyId?: string;
  registrationUrl: string;
  identity: SignupIdentity;
  /** The consent grant. A detail outside it never reaches the task. */
  fieldsAllowed: readonly ShareableSignupField[];
  session: {
    label: string;
    startsAt: string;
    endsAt: string;
    partySize?: number | null;
    seatingNote?: string | null;
  };
  approvedPriceCents: number | null;
  /** The parent's own Link wallet. Null keeps the run at checkout: the parent pays. */
  payment: SignupPaymentWallet | null;
  providerSession: { storageState: ProviderStorageState; browserUseProfileId: string | null };
  /**
   * The loaded capture is still this parent's. Called after the empty profile
   * exists and before the login is put in it. False: the profile is deleted
   * and the run stops.
   */
  confirmCapture?: () => Promise<boolean>;
  /**
   * Stores the profile id once the login is in it. False, or a throw: the
   * profile is deleted and the run stops. A missing return counts as stored.
   */
  onProfileCreated: (profileId: string) => Promise<boolean | undefined>;
  /**
   * Residential proxy country for this provider, or null (the default) to run
   * without one. See `browserUseProxyFor`.
   */
  proxyCountryCode?: string | null;
  /** Decrypted only for this run. Never logged. Absent when the flag is off. */
  credentials?: { username: string; password: string; totp: string | null } | null;
  accountCreate?: boolean;
  joinWaitlist?: boolean;
  askedStart?: string | null;
  /**
   * A verification code or link read from the parent's Gmail. Bound as a secret.
   * Never logged and never put in the task text.
   */
  emailCode?: string | null;
  /** The parent's yes covers the site's terms and privacy checkboxes. */
  siteTermsAccepted?: boolean;
  /**
   * One look in the family's signup mailbox. The engine polls it. Absent: an
   * activation email cannot be opened, and the run stops.
   */
  readActivationLink?: () => Promise<ActivationLinkRead>;
  /** Set only on the follow-up task, after this browser opened the link. */
  activationOpened?: boolean;
  /**
   * This run created the account and stored the password it generated.
   * A parent's saved login is not this.
   */
  generatedAccount?: boolean;
  /** Set only on the sign-in task, after the page is this account's own site. */
  generatedAccountSignIn?: boolean;
}

/** The agent's outcomes plus the two that only the payment step reaches. */
export type BrowserUseEngineOutcome =
  | BrowserUseSignupOutcome
  | 'completed'
  | 'payment_not_approved'
  /** The provider's mail asked staff to approve the account. No link was opened. */
  | 'pending_approval';

export interface BrowserUseSignupResult {
  outcome: BrowserUseEngineOutcome;
  detail: BrowserUseEngineDetail;
  /** Credential-grade. Hand to the parent only; never log or audit it. */
  liveViewUrl: string | null;
  checkoutUrl: string | null;
  holdExpiresAt: Date | null;
  cartTotalCents: number | null;
  /** Set when the agent paid; otherwise read later with `readBrowserUseConfirmation`. */
  confirmationNumber: string | null;
  /** The open time a rush page states, as written. */
  opensAt: string | null;
  /** What the provider charged the one-time Link card. Equals the cart total. */
  amountChargedCents: number | null;
  runId: string | null;
  /** Browser Use session id, for the confirmation follow-up. */
  sessionId: string | null;
  /** The runs' model and search charge only. */
  costUsd: string | null;
  /**
   * GET /sessions/{id}/cost after the browser stopped: model, search, browser
   * time and proxy. Null while the browser is kept open for a parent.
   */
  sessionCostUsd: string | null;
  /** The run's browser, so a later step can stop it. Never a credential. */
  browserId: string | null;
  /**
   * Set only while `BROWSER_USE_RECORD_ENABLED` is on: the browser id Browser Use keys
   * the recording on. The recording URL is a credential and is not kept.
   */
  recordingId?: string | null;
  recordingAvailable?: boolean | null;
  recordingReady?: boolean;
  passwordRejectionMessage?: string | null;
  passwordRule?: string | null;
  siteChoices?: SiteChoice[];
  seatsOpen?: number | null;
  fees?: SiteFees | null;
  /** Solver codes. The page URL is not kept. */
  captcha?: ReturnType<typeof emptyCaptcha>;
  /**
   * The staff-approval note's internal date. The wait starts then, so a note
   * that arrived during the poll is not treated as already too old.
   */
  approvalAtMs?: number;
}

export type BrowserUseConfirmationResult =
  | {
      outcome: 'confirmed';
      confirmationNumber: string | null;
      costUsd: string | null;
      sessionCostUsd: string | null;
    }
  | { outcome: 'not_confirmed'; costUsd: string | null; sessionCostUsd: string | null }
  | { outcome: 'error'; detail: BrowserUseEngineDetail; sessionCostUsd: string | null };

export interface BrowserUseEngineDeps {
  api: BrowserUseApi;
  /** Null names a missing CDP client; a fresh profile cannot be seeded then. */
  seeder: ProviderSessionSeeder | null;
  /** Returns the versioned skill body by name. */
  loadTask: (skill: string) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** Attaches over CDP to read which site a run's browser is on. Undefined connects with playwright-core. */
  connect?: PageWitnessPorts['connect'];
  /**
   * Unset: the solver must be on before a signup run continues. The operator
   * dry-run sets `leave_on` and does not send `solveCaptchas: false`.
   */
  captchaSolver?: 'leave_on';
  /** Opens an already-allowed activation link. Unset uses the run's own browser. */
  openActivationLink?: (input: {
    url: string;
    providerHost: string;
    browserId: string;
  }) => Promise<ActivationOpen>;
  /**
   * The open page after activation, read by code. Unset reads the browser.
   * A test injects this so a reported address cannot authorize the password.
   */
  readSignInPage?: (browserId: string) => Promise<string | null>;
}

export function failure(
  outcome: BrowserUseEngineOutcome,
  detail: BrowserUseEngineDetail,
  run: { runId?: string | null; sessionId?: string | null; costUsd?: string | null } = {},
): BrowserUseSignupResult {
  return {
    outcome,
    detail,
    liveViewUrl: null,
    checkoutUrl: null,
    holdExpiresAt: null,
    cartTotalCents: null,
    confirmationNumber: null,
    opensAt: null,
    amountChargedCents: null,
    runId: run.runId ?? null,
    sessionId: run.sessionId ?? null,
    costUsd: run.costUsd ?? null,
    sessionCostUsd: null,
    browserId: null,
  };
}

/** Only the slots on the consent grant, and only those with a value. */
export function signupFacts(
  input: Pick<
    BrowserUseSignupInput,
    | 'fieldsAllowed'
    | 'identity'
    | 'session'
    | 'registrationUrl'
    | 'approvedPriceCents'
    | 'credentials'
    | 'accountCreate'
    | 'joinWaitlist'
    | 'askedStart'
    | 'emailCode'
    | 'siteTermsAccepted'
    | 'activationOpened'
    | 'generatedAccountSignIn'
  >,
): Record<string, unknown> {
  const grant = new Set<string>(input.fieldsAllowed);
  const pick = (slot: ShareableSignupField, value: string | number | null | undefined) => {
    if (!grant.has(slot) || value === null || value === undefined) return undefined;
    if (typeof value === 'string' && value.trim().length === 0) return undefined;
    return typeof value === 'string' ? value.trim() : value;
  };
  const { identity, session } = input;
  const marked = isEnabled('untrusted-field-marking');
  const label = pick('session', session.label);
  const note = (slot: ShareableSignupField, value: string | null | undefined) => {
    if (!grant.has(slot) || value === null || value === undefined) return undefined;
    return value;
  };
  const emergency =
    grant.has('emergency_contact') && identity.emergencyContact?.name?.trim()
      ? {
          name: identity.emergencyContact.name.trim(),
          phone: identity.emergencyContact.phone.trim(),
          relationship: identity.emergencyContact.relationship.trim(),
        }
      : undefined;
  return {
    registration_url: input.registrationUrl,
    approved_price_cents: input.approvedPriceCents,
    session: {
      label: typeof label === 'string' ? presentUntrusted(marked, 'web', 'label', label) : label,
      starts_at: session.startsAt,
      ends_at: session.endsAt,
      party_size: pick('party_size', session.partySize),
      seating_note: pick('seating_note', session.seatingNote),
    },
    child: {
      first_name: pick('child_first_name', identity.childFirstName),
      last_name: pick('child_last_name', identity.childLastName),
      date_of_birth: pick('child_dob', identity.childDob),
      ...(note('medical_notes', identity.medicalNotes) !== undefined
        ? { medical_notes: identity.medicalNotes }
        : {}),
      ...(note('allergy_notes', identity.allergyNotes) !== undefined
        ? { allergy_notes: identity.allergyNotes }
        : {}),
    },
    parent: {
      first_name: pick('parent_first_name', identity.parentFirstName),
      email: pick('parent_email', identity.parentEmail),
      postal_code: pick('postal_code', identity.postalCode),
      ...(pick('parent_phone', identity.parentPhone) !== undefined
        ? { phone: pick('parent_phone', identity.parentPhone) }
        : {}),
      ...(pick('street_address', identity.streetAddress) !== undefined
        ? { street_address: pick('street_address', identity.streetAddress) }
        : {}),
      ...(emergency ? { emergency_contact: emergency } : {}),
    },
    ...(grant.has('waiver') &&
    identity.waiverAccepted !== null &&
    identity.waiverAccepted !== undefined
      ? { waiver_accepted: identity.waiverAccepted }
      : {}),
    ...(identity.pageAnswers && Object.keys(identity.pageAnswers).length > 0
      ? { page_fields: identity.pageAnswers }
      : {}),
    ...(input.siteTermsAccepted ? { site_terms: 'accepted' } : {}),
    credentials: input.credentials ? credentialFactAliases(Boolean(input.credentials.totp)) : null,
    account_create: input.accountCreate === true && providerAccountCreateEnabled(),
    ...(input.emailCode ? { email_code_alias: PROVIDER_EMAIL_CODE_ALIAS } : {}),
    ...(input.activationOpened ? { activation_opened: true } : {}),
    ...(input.generatedAccountSignIn ? { generated_account_sign_in: true } : {}),
    join_waitlist: input.joinWaitlist === true,
    // It can be a site option's own words, and no skill reads it.
    ...(browserUseSignupHardeningEnabled() ? {} : { asked_start: input.askedStart ?? null }),
  };
}

export function secretBindingsFor(
  input: Pick<BrowserUseSignupInput, 'registrationUrl' | 'credentials' | 'emailCode'>,
) {
  if (!input.credentials && !input.emailCode) return undefined;
  const host = signupProviderHost(new URL(input.registrationUrl).hostname);
  const bindings = input.credentials
    ? credentialSecretBindings({
        host,
        allowedDomains: signupProviderHostAliases(host),
        username: input.credentials.username,
        password: input.credentials.password,
        totp: input.credentials.totp,
      })
    : [];
  if (input.emailCode) {
    bindings.push({
      alias: PROVIDER_EMAIL_CODE_ALIAS,
      source: { type: 'inline', value: input.emailCode },
      allowedDomains: signupProviderHostAliases(host),
    });
  }
  return bindings;
}

/** Appended to every signup task of a hardened run. Otherwise the task is today's. */
export async function withControl(
  deps: Pick<BrowserUseEngineDeps, 'loadTask'>,
  skillBody: string,
): Promise<string> {
  if (!browserUseSignupHardeningEnabled()) return skillBody;
  return `${skillBody}\n\n${await deps.loadTask(CONTROL_SKILL)}`;
}

export { withSavedSignIn };

/** The one-shot signup skill, fill lines, and, when armed, the saved-sign-in lines. */
export async function oneShotSignupTask(
  deps: Pick<BrowserUseEngineDeps, 'loadTask'>,
  credentials: BrowserUseSignupInput['credentials'],
): Promise<string> {
  const body = `${await withControl(deps, await deps.loadTask(SIGNUP_SKILL))}\n\n${await deps.loadTask(FILL_SKILL)}`;
  return withSavedSignIn(deps, body, credentials);
}

export function taskWithFacts(skillBody: string, facts: Record<string, unknown>): string {
  return `${skillBody.trim()}\n\n## This registration\n\n\`\`\`json\n${JSON.stringify(facts, null, 2)}\n\`\`\`\n`;
}

type RunWait =
  | { kind: 'terminal'; status: BrowserUseRunStatus; liveViewUrl: string | null }
  | { kind: 'timeout'; liveViewUrl: string | null };

/** The run's browser id, from a browser event or the session's browser list. */
export interface BrowserTracker {
  browserId: string | null;
  /** Set as soon as Browser Use creates a run or session, so a throw can carry it. */
  runId?: string | null;
  sessionId?: string | null;
  /** `deps.now()` when this engine call started. A hold already behind it is not a hand-off. */
  openedAt?: Date;
  /** Solver codes from run events. The page URL is not kept. */
  captcha?: ReturnType<typeof emptyCaptcha>;
}

/**
 * The signup engine threw. Carries the run and session ids it had created (null
 * when none was), and the session's cost when the browser could be stopped, so
 * the caller only releases a held allowance when no session ever existed.
 */
export class BrowserUseEngineThrew extends Error {
  readonly runId: string | null;
  readonly sessionId: string | null;
  readonly browserId: string | null;
  readonly sessionCostUsd: string | null;
  constructor(
    cause: unknown,
    ids: {
      runId: string | null;
      sessionId: string | null;
      browserId: string | null;
      sessionCostUsd: string | null;
    },
  ) {
    super('browser use engine threw', { cause });
    this.name = cause instanceof Error ? cause.name : 'BrowserUseEngineThrew';
    this.runId = ids.runId;
    this.sessionId = ids.sessionId;
    this.browserId = ids.browserId;
    this.sessionCostUsd = ids.sessionCostUsd;
  }
}

export async function waitForSavedSignIn(
  deps: BrowserUseEngineDeps,
  runId: string,
  deadline: number,
  tracker: BrowserTracker = { browserId: null },
  signIn?: {
    credentials?: BrowserUseSignupInput['credentials'];
    parentEmail?: string | null;
  },
): Promise<RunWait & { inventedCredentials: boolean }> {
  const watch = emptySavedSignInWatch();
  const watching = watchingSavedSignIn(signIn?.credentials);
  const allowed = signIn?.parentEmail ? [signIn.parentEmail] : [];
  const waited = await waitForRunUntil(
    deps,
    runId,
    deadline,
    tracker,
    watching
      ? {
          onEvent: (event) => {
            noteSavedSignInEvent(watch, event, allowed);
          },
          halt: () => watch.inventedEmail,
        }
      : undefined,
  );
  if (watch.inventedEmail) {
    await deps.api.cancelRun(runId).catch(() => undefined);
    console.warn({ runId, detail: 'invented_credentials' }, 'browser use: invented sign-in');
  }
  return { ...waited, inventedCredentials: watch.inventedEmail };
}

export async function waitForRun(
  deps: BrowserUseEngineDeps,
  runId: string,
  tracker: BrowserTracker = { browserId: null },
  signIn?: {
    credentials?: BrowserUseSignupInput['credentials'];
    parentEmail?: string | null;
  },
): Promise<RunWait & { inventedCredentials: boolean }> {
  const waited = await waitForSavedSignIn(
    deps,
    runId,
    deps.now().getTime() + RUN_DEADLINE_MS,
    tracker,
    signIn,
  );
  if (waited.kind === 'timeout') await deps.api.cancelRun(runId).catch(() => undefined);
  return waited;
}

/**
 * The solver is on unless the browser says `solveCaptchas: false`. A missing
 * field is the API default, which is on. An explicit false stops the run.
 */
async function requireSolverOn(deps: BrowserUseEngineDeps, browserId: string): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      const flag = (await deps.api.getBrowser(browserId)).solveCaptchas;
      if (flag === true || flag === null) return;
      break;
    } catch (error) {
      const refused = error instanceof BrowserUseApiError && error.status < 500;
      if (refused || tries >= SOLVER_READ_TRIES) throw error;
      await deps.sleep(POLL_INTERVAL_MS);
    }
  }
  console.error({ browserId }, 'browser use: the captcha solver is off');
  throw new CaptchaSolverNotOff(200, '/browsers');
}

export function apiErrorDetail(error: BrowserUseApiError): 'captcha_solver' | 'api_error' {
  return error instanceof CaptchaSolverNotOff ? 'captcha_solver' : 'api_error';
}

/** How many times a stop is tried. The second failure is left for the reaper. */
const STOP_ATTEMPTS = 2;

function browserIdOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Name and status only. A message or a response body can carry a URL or a key. */
function recordedStopError(error: unknown): { error: string; status: number | null } {
  if (error instanceof BrowserUseApiError) return { error: error.name, status: error.status };
  return { error: error instanceof Error ? error.name : 'unknown', status: null };
}

/**
 * The browser id is not on the run. The reaper stops a browser this database has
 * never stored once it is older than the 4-hour lifetime.
 */
function noteUnknownBrowser(ids: { sessionId: string | null; runId?: string | null }): void {
  console.warn(
    { browserId: 'unknown', sessionId: ids.sessionId, runId: ids.runId ?? null, reaper: 'age' },
    'browser use: browser id unknown; the reaper age rule covers it',
  );
}

/** The list's active browser for this session, or null. A thrown list is not an id. */
async function lookupSessionBrowser(
  deps: BrowserUseEngineDeps,
  sessionId: string,
  noted: { current: boolean },
): Promise<string | null> {
  try {
    return await deps.api.browserForSession(sessionId);
  } catch (error) {
    if (!noted.current) {
      noted.current = true;
      console.warn(recordedStopError(error), 'browser use: session browser list failed');
    }
    return null;
  }
}

/** Remember the id before any await, then ask the browser that its solver is on. */
async function adoptBrowser(
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  browserId: string,
): Promise<void> {
  const known = tracker.browserId;
  tracker.browserId = browserId;
  if (browserId !== known && deps.captchaSolver !== 'leave_on') {
    await requireSolverOn(deps, browserId);
  }
}

/**
 * PATCH /browsers/{id} {"action":"stop"}. A failure is logged and tried once
 * more. Still failing, the browser is left for the reaper and a warning names that.
 * A 404 is already not billing.
 */
async function stopOwnedBrowser(deps: BrowserUseEngineDeps, browserId: string): Promise<boolean> {
  let recorded = { error: 'unknown', status: null as number | null };
  for (let attempt = 1; attempt <= STOP_ATTEMPTS; attempt += 1) {
    try {
      await deps.api.stopBrowser(browserId);
      return true;
    } catch (error) {
      if (error instanceof BrowserUseApiError && error.status === 404) return true;
      recorded = recordedStopError(error);
      console.warn({ browserId, attempt, ...recorded }, 'browser use: stop failed');
    }
  }
  console.warn(
    { browserId, attempts: STOP_ATTEMPTS, ...recorded, reaper: 'left' },
    'browser use: stop failed; left for the reaper',
  );
  return false;
}

function logCaptcha(tracker: BrowserTracker): void {
  const captcha = tracker.captcha;
  if (!captcha?.started) return;
  console.info(
    {
      captcha_vendor: captcha.vendor,
      captcha_started: captcha.started,
      captcha_success: captcha.success,
      captcha_duration_ms: captcha.durationMs,
    },
    'browser use: captcha',
  );
}

/** Polls until the run ends or `deadline` (epoch ms) passes. Leaves a run still going running. */
export async function waitForRunUntil(
  deps: BrowserUseEngineDeps,
  runId: string,
  deadline: number,
  tracker: BrowserTracker = { browserId: null },
  hooks?: {
    onEvent?: (event: BrowserUseRunEvent) => void | Promise<void>;
    /** After this poll's events. A true `halt` ends the wait without another sleep. */
    afterPoll?: () => void | Promise<void>;
    halt?: () => boolean;
  },
): Promise<RunWait> {
  let cursor = 0;
  let live: string | null = null;
  const lookupNoted = { current: false };
  for (;;) {
    const status = await deps.api.getRunStatus(runId);
    for (let page = 0; page < 20; page += 1) {
      const events = await deps.api.getRunEvents(runId, cursor);
      for (const event of events.events) {
        cursor = Math.max(cursor, event.id);
        tracker.captcha = noteCaptcha(
          tracker.captcha ?? emptyCaptcha(),
          event,
          deps.now().getTime(),
        );
        await hooks?.onEvent?.(event);
        if (event.type === 'browser.ready' || event.type === 'browser.reattached') {
          const announced = event.data.live_view_url;
          const pinned = liveViewUrl(announced);
          if (pinned === null && announced !== undefined && announced !== null) {
            console.warn({ refused: 'live_view_host' }, 'browser use: live view refused');
          }
          live = pinned ?? live;
          const browserId = browserIdOf(event.data.browser_session_id);
          if (browserId) await adoptBrowser(deps, tracker, browserId);
        }
      }
      if (events.nextAfter === null || events.nextAfter <= cursor) {
        if (events.nextAfter !== null) cursor = Math.max(cursor, events.nextAfter);
        break;
      }
      cursor = events.nextAfter;
    }
    // The id is on the browser, not the run. Ask for it the moment the events omit it.
    if (!tracker.browserId && tracker.sessionId) {
      const found = await lookupSessionBrowser(deps, tracker.sessionId, lookupNoted);
      if (found) await adoptBrowser(deps, tracker, found);
    }
    await hooks?.afterPoll?.();
    if (TERMINAL_RUN_STATUSES.includes(status)) {
      logCaptcha(tracker);
      return { kind: 'terminal', status, liveViewUrl: live };
    }
    if (hooks?.halt?.()) {
      logCaptcha(tracker);
      return { kind: 'terminal', status: 'cancelled', liveViewUrl: live };
    }
    if (deps.now().getTime() >= deadline) {
      logCaptcha(tracker);
      return { kind: 'timeout', liveViewUrl: live };
    }
    await deps.sleep(POLL_INTERVAL_MS);
  }
}

export async function ensureProfile(
  input: Pick<
    BrowserUseSignupInput,
    | 'providerSession'
    | 'correlationId'
    | 'confirmCapture'
    | 'onProfileCreated'
    | 'proxyCountryCode'
    | 'registrationUrl'
    | 'credentials'
  >,
  deps: BrowserUseEngineDeps,
): Promise<
  | { ok: true; profileId: string }
  | { ok: false; outcome: 'error' | 'needs_login'; detail: BrowserUseEngineDetail }
> {
  const existing = input.providerSession.browserUseProfileId;
  if (existing) return { ok: true, profileId: existing };
  if (!deps.seeder) return { ok: false, outcome: 'error', detail: 'seed_unavailable' };
  const captured = input.providerSession.storageState;
  const hardened = browserUseSignupHardeningEnabled();
  const session = hardened
    ? portalSessionOnly(captured, input.registrationUrl, deps.now())
    : captured;
  if (hardened && holdsNothing(session) && !input.credentials) {
    console.info(
      { correlationId: input.correlationId, detail: 'no_provider_session' },
      'browser use: the saved session holds nothing for this portal',
    );
    return { ok: false, outcome: 'needs_login', detail: 'no_provider_session' };
  }
  const profile = await deps.api.createProfile({
    name: 'hale-signup',
    userId: input.correlationId,
  });
  if (input.confirmCapture) {
    let stillOurs = false;
    try {
      stillOurs = await input.confirmCapture();
    } catch (error) {
      console.error(
        { err: error instanceof Error ? error.name : 'unknown' },
        'browser use: capture check failed',
      );
    }
    if (!stillOurs) {
      await forgetRemoteProfile(deps.api, profile.id);
      return { ok: false, outcome: 'error', detail: 'capture_replaced' };
    }
  }
  const browser = await deps.api.createBrowser({
    profileId: profile.id,
    timeoutMinutes: SEED_BROWSER_TIMEOUT_MINUTES,
    proxyCountryCode: input.proxyCountryCode ?? null,
  });
  let seeded = false;
  let failed: {
    ok: false;
    outcome: 'error';
    detail: 'browser_unavailable' | 'seed_failed';
  } | null = null;
  try {
    if (!browser.cdpUrl) {
      failed = { ok: false, outcome: 'error', detail: 'browser_unavailable' };
    } else {
      try {
        await deps.seeder.seed(browser.cdpUrl, session);
        seeded = true;
      } catch {
        failed = { ok: false, outcome: 'error', detail: 'seed_failed' };
      }
    }
  } finally {
    // Stopping saves the seeded cookies into the profile. A failed stop is not a seeded profile.
    const stopped = await stopOwnedBrowser(deps, browser.id);
    if (seeded && !stopped) failed = { ok: false, outcome: 'error', detail: 'seed_failed' };
  }
  if (failed) {
    await forgetRemoteProfile(deps.api, profile.id);
    return failed;
  }
  let recorded: boolean | undefined = false;
  try {
    recorded = await input.onProfileCreated(profile.id);
  } catch (error) {
    console.error(
      { err: error instanceof Error ? error.name : 'unknown' },
      'browser use: profile id was not stored',
    );
  }
  if (recorded === false) {
    await forgetRemoteProfile(deps.api, profile.id);
    return { ok: false, outcome: 'error', detail: 'capture_replaced' };
  }
  return { ok: true, profileId: profile.id };
}

/** Deletes a profile that must not stay usable. The id is not logged. */
async function forgetRemoteProfile(
  api: { deleteProfile(profileId: string): Promise<void> },
  profileId: string,
): Promise<void> {
  try {
    await api.deleteProfile(profileId);
  } catch (error) {
    console.error(
      { err: error instanceof Error ? error.name : 'unknown' },
      'browser use: profile delete failed',
    );
  }
}

/**
 * A live view keeps the browser while its window was still open when this call started.
 * No window means open. A hold this call itself set can fall behind the clock while a
 * later step runs; that browser is the one about to be handed over, so it stays.
 */
function handoffStillOpen(
  result: { liveViewUrl: string | null; holdExpiresAt?: Date | null },
  openedAt: Date,
): boolean {
  if (result.liveViewUrl === null) return false;
  if (result.holdExpiresAt == null) return true;
  return result.holdExpiresAt.getTime() > openedAt.getTime();
}

/**
 * Stops the run's browser once the outcome is known, unless a parent is still
 * inside the takeover window, then reads the session's true cost. An expired
 * window stops the browser. The 900s keepAlive is that window.
 */
export async function settleBrowser<T extends BrowserUseSignupResult | BrowserUsePlanResult>(
  deps: BrowserUseEngineDeps,
  result: T,
  tracker: BrowserTracker,
): Promise<T> {
  if (!handoffStillOpen(result, tracker.openedAt ?? deps.now())) {
    const expired = result.liveViewUrl !== null;
    const sessionCostUsd = await stopAndReadCost(deps, result, tracker);
    return await withRecording(deps, {
      ...result,
      browserId: tracker.browserId,
      ...(tracker.captcha ? { captcha: tracker.captcha } : {}),
      ...(expired ? { liveViewUrl: null } : {}),
      sessionCostUsd,
    });
  }
  if (!tracker.browserId && tracker.sessionId) {
    const found = await lookupSessionBrowser(deps, tracker.sessionId, { current: false });
    if (found) tracker.browserId = found;
  }
  const settled = {
    ...result,
    browserId: tracker.browserId,
    ...(tracker.captcha ? { captcha: tracker.captcha } : {}),
  };
  if (!settled.browserId && settled.sessionId) noteUnknownBrowser(settled);
  return await withRecording(deps, settled);
}

async function withRecording<T extends BrowserUseSignupResult | BrowserUsePlanResult>(
  deps: BrowserUseEngineDeps,
  result: T,
): Promise<T> {
  const recording = await noteBrowserUseRecording(deps.api, result.browserId);
  if (!recording) return result;
  return { ...result, ...recording };
}

export async function stopAndReadCost(
  deps: BrowserUseEngineDeps,
  ids: { browserId: string | null; sessionId: string | null; runId?: string | null },
  tracker?: BrowserTracker,
): Promise<string | null> {
  let browserId = browserIdOf(ids.browserId) ?? tracker?.browserId ?? null;
  const sessionId = ids.sessionId ?? tracker?.sessionId ?? null;
  if (!browserId && sessionId) {
    browserId = await lookupSessionBrowser(deps, sessionId, { current: false });
    if (browserId && tracker) tracker.browserId = browserId;
  }
  if (browserId) await stopOwnedBrowser(deps, browserId);
  else if (sessionId) {
    noteUnknownBrowser({ sessionId, runId: ids.runId ?? tracker?.runId ?? null });
  }
  if (!sessionId) return null;
  try {
    return (await deps.api.getSessionCost(sessionId)).totalCostUsd;
  } catch {
    return null;
  }
}

export async function runBrowserUseSignup(
  input: BrowserUseSignupInput,
  deps: BrowserUseEngineDeps,
): Promise<BrowserUseSignupResult> {
  const tracker: BrowserTracker = {
    browserId: null,
    runId: null,
    sessionId: null,
    openedAt: deps.now(),
  };
  let result: BrowserUseSignupResult;
  try {
    result = await driveSignup(input, deps, tracker);
  } catch (error) {
    const sessionId = tracker.sessionId ?? null;
    const sessionCostUsd = await stopAndReadCost(
      deps,
      { browserId: tracker.browserId, sessionId, runId: tracker.runId },
      tracker,
    ).catch(() => null);
    throw new BrowserUseEngineThrew(error, {
      runId: tracker.runId ?? null,
      sessionId,
      browserId: tracker.browserId,
      sessionCostUsd,
    });
  }
  return settleBrowser(deps, result, tracker);
}

async function signInPageUrl(
  deps: BrowserUseEngineDeps,
  browserId: string | null,
): Promise<string | null> {
  if (!browserId) return null;
  try {
    if (deps.readSignInPage) return await deps.readSignInPage(browserId);
    return await readOpenHttpsPage(
      {
        getCdpUrl: async (id) => (await deps.api.getBrowser(id)).cdpUrl ?? null,
        ...(deps.connect ? { connect: deps.connect } : {}),
      },
      browserId,
    );
  } catch {
    return null;
  }
}

/**
 * One more run on this session, only when the sign-in page is the account this
 * run just created and the password is the one Hale stored for it. The password
 * stays in the binding. Nothing here is logged.
 */
export async function startGeneratedAccountSignIn(args: {
  registrationUrl: string;
  generatedAccount?: boolean;
  credentials?: BrowserUseSignupInput['credentials'];
  deps: BrowserUseEngineDeps;
  tracker: BrowserTracker;
  sessionId: string;
  task: string;
  outputSchema: Record<string, unknown>;
  maxCostUsd: number;
}): Promise<{ started: false } | { started: true; runId: string }> {
  const stored = storedGeneratedAccount({
    generatedAccount: args.generatedAccount,
    username: args.credentials?.username,
    password: args.credentials?.password,
  });
  if (!stored || !args.credentials) return { started: false };
  const decision = decideGeneratedSignIn({
    accountPageUrl: args.registrationUrl,
    signInPageUrl: await signInPageUrl(args.deps, args.tracker.browserId),
    storedGeneratedAccount: stored,
  });
  if (!decision.signIn) return { started: false };
  const { resumeSessionRun } = await import('./session-resume');
  const turn = args.tracker as BrowserTracker & { runAttempted: boolean; turnTaken: boolean };
  turn.runAttempted = true;
  turn.turnTaken = true;
  const resumed = await resumeSessionRun(args.deps, turn, {
    sessionId: args.sessionId,
    text: args.task,
    maxCostUsd: args.maxCostUsd,
    outputSchema: args.outputSchema,
    secretBindings: generatedSignInBindings({
      username: args.credentials.username,
      password: args.credentials.password,
      hosts: decision.hosts,
    }),
  });
  if (!resumed.ok) return { started: false };
  args.tracker.runId = resumed.runId;
  return { started: true, runId: resumed.runId };
}

/**
 * Opens the activation link in this browser, then continues the same session.
 * session-resume imports this module, so the resume is loaded from here.
 * The link is not written into the task. The password is not on this run.
 */
async function followActivationLink(
  input: BrowserUseSignupInput,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
  sessionId: string | null,
): Promise<
  | { ok: true; url: string; runId: string; signedIn?: boolean }
  | { ok: false; detail: BrowserUseEngineDetail; atMs?: number }
> {
  const providerHost = signupProviderHost(new URL(input.registrationUrl).hostname);
  const opened = await openResolvedActivationLink({
    ...(input.readActivationLink ? { read: input.readActivationLink } : {}),
    providerHost,
    browserId: tracker.browserId,
    sleep: deps.sleep,
    now: deps.now,
    ...(deps.openActivationLink ? { open: deps.openActivationLink } : {}),
    getCdpUrl: async (browserId) => (await deps.api.getBrowser(browserId)).cdpUrl ?? null,
  });
  if (!opened.ok && opened.detail === 'account_approved') {
    if (!sessionId) return opened;
    const task = taskWithFacts(
      await oneShotSignupTask(deps, input.credentials),
      signupFacts({ ...input, generatedAccountSignIn: true }),
    );
    const started = await startGeneratedAccountSignIn({
      registrationUrl: input.registrationUrl,
      generatedAccount: input.generatedAccount,
      credentials: input.credentials,
      deps,
      tracker,
      sessionId,
      task,
      outputSchema: BROWSER_USE_SIGNUP_OUTPUT_SCHEMA,
      maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
    });
    if (!started.started) return opened;
    return { ok: true, url: '', runId: started.runId, signedIn: true };
  }
  if (!opened.ok) return opened;
  if (!sessionId) return { ok: false, detail: 'activation_link_unopened' };
  const { resumeSessionRun } = await import('./session-resume');
  const task = taskWithFacts(
    await oneShotSignupTask(deps, input.credentials),
    signupFacts({ ...input, activationOpened: true }),
  );
  const bindings = activationFollowBindings(secretBindingsFor(input));
  const resumed = await resumeSessionRun(
    deps,
    { ...tracker, runAttempted: true, turnTaken: true },
    {
      sessionId,
      text: task,
      maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
      outputSchema: BROWSER_USE_SIGNUP_OUTPUT_SCHEMA,
      ...(bindings ? { secretBindings: bindings } : {}),
    },
  );
  if (!resumed.ok) return { ok: false, detail: resumed.detail };
  return { ok: true, url: opened.url, runId: resumed.runId };
}

async function driveSignup(
  input: BrowserUseSignupInput,
  deps: BrowserUseEngineDeps,
  tracker: BrowserTracker,
): Promise<BrowserUseSignupResult> {
  let runId: string | null = null;
  let sessionId: string | null = null;
  let ids: { runId: string | null; sessionId: string | null; costUsd: string | null } = {
    runId: null,
    sessionId: null,
    costUsd: null,
  };
  try {
    const profile = await ensureProfile(input, deps);
    if (!profile.ok) return failure(profile.outcome, profile.detail);

    const task = taskWithFacts(
      await oneShotSignupTask(deps, input.credentials),
      signupFacts(input),
    );
    const run = await deps.api.createRun({
      task,
      outputSchema: BROWSER_USE_SIGNUP_OUTPUT_SCHEMA,
      ...signupRunModel(),
      browserSettings: withPaymentHandoffBrowser(
        {
          profileId: profile.profileId,
          record: browserUseRecordEnabled(),
          proxyCountryCode: input.proxyCountryCode ?? null,
        },
        input.familyId,
      ),
      keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
      agentmail: false,
      maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
      ...(secretBindingsFor(input) ? { secretBindings: secretBindingsFor(input) } : {}),
    });
    runId = run.id;
    sessionId = run.sessionId;
    tracker.runId = run.id;
    tracker.sessionId = run.sessionId || null;

    const waited = await waitForRun(deps, run.id, tracker, {
      credentials: input.credentials,
      parentEmail: input.identity.parentEmail,
    });
    if (waited.inventedCredentials) {
      return failure('needs_login', 'login_wall', { runId, sessionId });
    }
    if (waited.kind === 'timeout') return failure('error', 'timeout', { runId, sessionId });
    const summary = await deps.api.getRun(run.id);
    ids = { runId, sessionId: summary.sessionId || sessionId, costUsd: summary.totalCostUsd };
    if (ids.sessionId) tracker.sessionId = ids.sessionId;
    if (waited.status === 'failed') return failure('error', 'run_failed', ids);
    if (waited.status === 'cancelled') return failure('error', 'run_cancelled', ids);

    let output = parseSignupOutput(summary.output);
    if (!output) return failure('error', 'unreadable_output', ids);
    // Code limit: stop before any payment > $0, even if a payment flag were on.
    if (output.payment_details_entered) return failure('error', 'payment_boundary', ids);

    let live = waited.liveViewUrl;
    let activationFollowed = false;
    let openedLink: string | null = null;
    if (output.outcome === 'needs_human' && output.detail === 'activation_link') {
      const followed = await followActivationLink(input, deps, tracker, ids.sessionId);
      if (!followed.ok) {
        if (followed.detail === 'pending_approval' || followed.detail === 'account_approved') {
          return {
            ...failure('pending_approval', followed.detail, ids),
            ...(followed.atMs ? { approvalAtMs: followed.atMs } : {}),
          };
        }
        return failure('error', followed.detail, ids);
      }
      runId = followed.runId;
      const nextWait = await waitForRun(deps, followed.runId, tracker, {
        credentials: input.credentials,
        parentEmail: input.identity.parentEmail,
      });
      if (nextWait.inventedCredentials) {
        return failure('needs_login', 'login_wall', {
          runId: followed.runId,
          sessionId: ids.sessionId,
        });
      }
      if (nextWait.kind === 'timeout') {
        return failure('error', 'timeout', { runId: followed.runId, sessionId: ids.sessionId });
      }
      const nextSummary = await deps.api.getRun(followed.runId);
      ids = {
        runId: followed.runId,
        sessionId: nextSummary.sessionId || ids.sessionId,
        costUsd: sumCost(ids.costUsd, nextSummary.totalCostUsd),
      };
      if (ids.sessionId) tracker.sessionId = ids.sessionId;
      if (nextWait.status === 'failed') return failure('error', 'run_failed', ids);
      if (nextWait.status === 'cancelled') return failure('error', 'run_cancelled', ids);
      const next = parseSignupOutput(nextSummary.output);
      if (!next) return failure('error', 'unreadable_output', ids);
      if (next.payment_details_entered) return failure('error', 'payment_boundary', ids);
      if (next.outcome === 'needs_human' && next.detail === 'activation_link') {
        return failure('error', 'activation_link_timeout', ids);
      }
      output = next;
      live = nextWait.liveViewUrl ?? live;
      activationFollowed = true;
      openedLink = followed.signedIn ? null : followed.url;
    }
    if (
      activationFollowed &&
      output.outcome === 'needs_login' &&
      output.detail === 'login_wall' &&
      ids.sessionId
    ) {
      const task = taskWithFacts(
        await oneShotSignupTask(deps, input.credentials),
        signupFacts({ ...input, activationOpened: true, generatedAccountSignIn: true }),
      );
      const started = await startGeneratedAccountSignIn({
        registrationUrl: input.registrationUrl,
        generatedAccount: input.generatedAccount,
        credentials: input.credentials,
        deps,
        tracker,
        sessionId: ids.sessionId,
        task,
        outputSchema: BROWSER_USE_SIGNUP_OUTPUT_SCHEMA,
        maxCostUsd: SIGNUP_RUN_MAX_COST_USD,
      });
      if (started.started) {
        runId = started.runId;
        const signedWait = await waitForRun(deps, started.runId, tracker, {
          credentials: input.credentials,
          parentEmail: input.identity.parentEmail,
        });
        if (signedWait.inventedCredentials) {
          return failure('needs_login', 'login_wall', {
            runId: started.runId,
            sessionId: ids.sessionId,
          });
        }
        if (signedWait.kind === 'timeout') {
          await deps.api.cancelRun(started.runId).catch(() => undefined);
        }
        if (
          signedWait.kind !== 'timeout' &&
          signedWait.status !== 'failed' &&
          signedWait.status !== 'cancelled'
        ) {
          const signedSummary = await deps.api.getRun(started.runId);
          ids = {
            runId: started.runId,
            sessionId: signedSummary.sessionId || ids.sessionId,
            costUsd: sumCost(ids.costUsd, signedSummary.totalCostUsd),
          };
          if (ids.sessionId) tracker.sessionId = ids.sessionId;
          const signedOutput = parseSignupOutput(signedSummary.output);
          if (signedOutput?.payment_details_entered) {
            return failure('error', 'payment_boundary', ids);
          }
          if (signedOutput?.outcome === 'reached_checkout') {
            output = signedOutput;
            live = signedWait.liveViewUrl ?? live;
          } else if (signedWait.liveViewUrl) {
            live = signedWait.liveViewUrl;
          }
        } else if (signedWait.liveViewUrl) {
          live = signedWait.liveViewUrl;
        }
      }
    }
    if (output.outcome === 'rush') {
      return { ...failure('rush', output.detail, ids), opensAt: output.opens_at };
    }
    if (output.outcome === 'reached_checkout') {
      const total = output.cart_total_cents;
      if (input.approvedPriceCents !== null && total !== null && total > input.approvedPriceCents) {
        return {
          ...failure('needs_human', 'price_change', ids),
          liveViewUrl: live,
          cartTotalCents: total,
        };
      }
      if (!live) return failure('error', 'no_live_view', ids);
      const holdMinutes = Math.min(
        output.hold_minutes ?? DEFAULT_CART_HOLD_MINUTES,
        CHECKOUT_KEEP_ALIVE_SECONDS / 60,
      );
      const checkout: BrowserUseSignupResult = {
        ...failure(output.outcome, output.detail, ids),
        liveViewUrl: live,
        checkoutUrl: withoutActivationLink(
          sameProviderHttpsUrl(output.checkout_url, input.registrationUrl),
          openedLink ?? '',
        ),
        holdExpiresAt: new Date(deps.now().getTime() + holdMinutes * 60_000),
        cartTotalCents: total,
      };
      // No approval is bound to a one-shot run, and its card hosts are the page's own words.
      // An activation follow stops on the payment page. It does not pay.
      if (activationFollowed || !input.payment || browserUseSignupHardeningEnabled())
        return checkout;
      return await payAtCheckout(input, deps, input.payment, checkout, tracker, {
        total,
        currency: output.cart_currency,
        paymentHosts: output.payment_hosts,
      });
    }
    return {
      ...failure(output.outcome, output.detail, ids),
      liveViewUrl: parentTakesOverLiveView(output.outcome, output.detail, takeoverLinkEnabled())
        ? live
        : null,
      cartTotalCents: output.cart_total_cents,
      passwordRejectionMessage: output.password_rejection_message,
      passwordRule: output.password_rule,
      siteChoices: output.site_choices,
      seatsOpen: output.seats_open,
      fees: output.fees,
    };
  } catch (error) {
    if (runId) await deps.api.cancelRun(runId).catch(() => undefined);
    if (error instanceof BrowserUseApiError)
      return failure('error', apiErrorDetail(error), { runId, sessionId });
    throw error;
  }
}

export function sumCost(a: string | null, b: string | null): string | null {
  if (a === null && b === null) return null;
  return (Number(a ?? 0) + Number(b ?? 0)).toFixed(4);
}

/** Shown to the parent in Link. Facts only: no child name, no card data. */
function spendContext(input: BrowserUseSignupInput, totalCents: number, currency: string): string {
  const host = signupProviderHost(new URL(input.registrationUrl).hostname);
  const amount = (totalCents / 100).toFixed(2);
  return `Registration for "${input.session.label}" starting ${input.session.startsAt} on ${host}, which you asked Hale to book. One-time card for the exact cart total of ${amount} ${currency.toUpperCase()}.`;
}

/**
 * The cart is held at checkout. The parent's own Link wallet issues a one-time
 * card for exactly the cart total once they approve with Face ID or a passkey;
 * no approval in the window hands the live checkout back to the parent.
 */
async function payAtCheckout(
  input: BrowserUseSignupInput,
  deps: BrowserUseEngineDeps,
  wallet: SignupPaymentWallet,
  checkout: BrowserUseSignupResult,
  tracker: BrowserTracker,
  cart: { total: number | null; currency: string | null; paymentHosts: readonly string[] },
): Promise<BrowserUseSignupResult> {
  const total = cart.total;
  if (
    total === null ||
    total <= 0 ||
    input.approvedPriceCents === null ||
    total > input.approvedPriceCents ||
    total > LINK_SPEND_CEILING_CENTS
  ) {
    return { ...checkout, detail: 'payment_ceiling' };
  }
  if (!cart.currency) return { ...checkout, detail: 'currency_unknown' };
  if (!checkout.sessionId) return checkout;
  const notApproved = (detail: BrowserUseEngineDetail): BrowserUseSignupResult => ({
    ...checkout,
    outcome: 'payment_not_approved',
    detail,
  });
  let requestId: string | null = null;
  const cancel = async () => {
    if (requestId) await wallet.api.cancelSpendRequest(requestId).catch(() => undefined);
  };
  try {
    const created = await wallet.api.createSpendRequest({
      amountCents: total,
      currency: cart.currency,
      merchantName: signupProviderHost(new URL(input.registrationUrl).hostname),
      merchantUrl: checkout.checkoutUrl ?? input.registrationUrl,
      context: spendContext(input, total, cart.currency),
      idempotencyKey: `hale-signup-${input.correlationId}-${total}`,
    });
    requestId = created.id;
    if (created.amount !== total) {
      await cancel();
      return notApproved('payment_failed');
    }
    const deadline = deps.now().getTime() + wallet.approvalWindowMinutes * 60_000;
    let status = created.status;
    while (status === 'pending_approval' || status === 'created') {
      if (deps.now().getTime() >= deadline) {
        await cancel();
        return notApproved('approval_timeout');
      }
      await deps.sleep(LINK_POLL_INTERVAL_MS);
      status = (await wallet.api.retrieveSpendRequest(created.id)).status;
    }
    if (status === 'denied') return notApproved('payment_denied');
    if (status !== 'approved') {
      await cancel();
      return notApproved('payment_failed');
    }
    const card = await wallet.api.retrieveCard(created.id);
    if (!card) {
      await cancel();
      return notApproved('card_unavailable');
    }
    return await placeOrder(input, deps, checkout, tracker, {
      total,
      currency: cart.currency,
      card,
      allowedDomains: cardAllowedDomains(input.registrationUrl, cart.paymentHosts),
      sessionId: checkout.sessionId,
      cancel,
    });
  } catch (error) {
    if (error instanceof LinkApiError) {
      await cancel();
      return notApproved('link_api_error');
    }
    throw error;
  }
}

function paymentTask(skillBody: string, facts: Record<string, unknown>): string {
  return `${skillBody.trim()}\n\n## This payment\n\n\`\`\`json\n${JSON.stringify(facts, null, 2)}\n\`\`\`\n`;
}

/**
 * A follow-up run in the same browser types the card by secret alias, only on
 * the provider's host and its payment frames, and places the order once.
 */
async function placeOrder(
  input: BrowserUseSignupInput,
  deps: BrowserUseEngineDeps,
  checkout: BrowserUseSignupResult,
  tracker: BrowserTracker,
  pay: {
    total: number;
    currency: string;
    card: LinkCard;
    allowedDomains: string[];
    sessionId: string;
    cancel: () => Promise<void>;
  },
): Promise<BrowserUseSignupResult> {
  const month = String(pay.card.expMonth).padStart(2, '0');
  const year = String(pay.card.expYear);
  const bind = (alias: string, value: string) => ({
    alias,
    source: { type: 'inline' as const, value },
    allowedDomains: pay.allowedDomains,
  });
  const secretBindings = [
    bind('card_number', pay.card.number),
    bind('card_expiry', `${month}/${year.slice(-2)}`),
    bind('card_exp_month', month),
    bind('card_exp_year', year),
    ...(pay.card.cvc ? [bind('card_cvc', pay.card.cvc)] : []),
    ...(pay.card.postalCode ? [bind('card_postal_code', pay.card.postalCode)] : []),
  ];
  let runId: string | null = null;
  const handsOn = (
    detail: BrowserUseEngineDetail,
    extra: Partial<BrowserUseSignupResult> = {},
  ): BrowserUseSignupResult => ({
    ...checkout,
    outcome: 'needs_human',
    detail,
    runId: runId ?? checkout.runId,
    ...extra,
  });
  try {
    const run = await deps.api.createRun({
      task: paymentTask(await deps.loadTask(PAYMENT_SKILL), {
        amount_cents: pay.total,
        currency: pay.currency,
        registration_url: input.registrationUrl,
      }),
      outputSchema: BROWSER_USE_PAYMENT_OUTPUT_SCHEMA,
      ...signupRunModel(),
      sessionId: pay.sessionId,
      secretBindings,
      keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
      agentmail: false,
      maxCostUsd: PAYMENT_RUN_MAX_COST_USD,
    });
    runId = run.id;
    const waited = await waitForRun(deps, run.id, tracker);
    const liveViewUrl = waited.liveViewUrl ?? checkout.liveViewUrl;
    if (waited.kind === 'timeout') {
      await deps.api.cancelRun(run.id).catch(() => undefined);
      return handsOn('timeout', { liveViewUrl });
    }
    const summary = await deps.api.getRun(run.id);
    const costUsd = sumCost(checkout.costUsd, summary.totalCostUsd);
    if (waited.status !== 'completed') return handsOn('run_failed', { liveViewUrl, costUsd });
    const output = parsePaymentOutput(summary.output);
    if (!output) return handsOn('unreadable_output', { liveViewUrl, costUsd });
    if (output.outcome === 'paid') {
      const charged = output.amount_charged_cents;
      if (charged !== pay.total) {
        return handsOn(charged === null ? 'charge_unverified' : 'charge_mismatch', {
          liveViewUrl,
          costUsd,
          amountChargedCents: charged,
          confirmationNumber: output.confirmation_number,
        });
      }
      if (!output.confirmation_number) {
        return handsOn('unconfirmed', { liveViewUrl, costUsd, amountChargedCents: charged });
      }
      return {
        ...checkout,
        outcome: 'completed',
        detail: 'none',
        liveViewUrl: null,
        checkoutUrl: null,
        holdExpiresAt: null,
        confirmationNumber: output.confirmation_number,
        amountChargedCents: charged,
        runId: run.id,
        costUsd,
      };
    }
    await pay.cancel();
    if (output.outcome === 'declined') {
      return {
        ...checkout,
        outcome: 'payment_not_approved',
        detail: 'card_declined',
        liveViewUrl,
        runId: run.id,
        costUsd,
      };
    }
    return handsOn(output.detail === 'none' ? 'page_error' : output.detail, {
      liveViewUrl,
      costUsd,
    });
  } catch (error) {
    if (runId) await deps.api.cancelRun(runId).catch(() => undefined);
    if (error instanceof BrowserUseApiError) {
      await pay.cancel();
      return handsOn(apiErrorDetail(error));
    }
    throw error;
  }
}

/**
 * A queued turn takes no `outputSchema`, so the schema goes in the text. Shared by every
 * queued turn (the confirmation read, VIL-718's takeover resume), byte for byte.
 */
export function withAnswerFormat(text: string, schema: Record<string, unknown>): string {
  return `${text.trim()}\n\n## Answer format\n\nReply with only one JSON object matching this JSON Schema, and nothing else:\n\n\`\`\`json\n${JSON.stringify(schema)}\n\`\`\`\n`;
}

function confirmationText(skillBody: string): string {
  return withAnswerFormat(skillBody, BROWSER_USE_CONFIRMATION_OUTPUT_SCHEMA);
}

/**
 * A queued turn has no outputSchema, so its answer may come back as JSON text. Anything that
 * is not a string (a run created with an outputSchema) comes back as it was.
 */
export function structuredOutput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const DEAD_QUEUE_STATUSES: ReadonlySet<string> = new Set([
  'cancelled',
  'superseded',
  'failed',
]);

/**
 * After the parent took over and paid on the live browser: the same session
 * continues with a queued message (POST /sessions/{id}/queue), so it reads the
 * page the parent left open instead of starting a new run. Read-only. Then the
 * browser stops and the session's full cost is read. A queued turn inherits
 * the session's model; Browser Use does not take a model on the queue.
 */
export async function readBrowserUseConfirmation(
  input: { sessionId: string; browserId?: string | null },
  deps: BrowserUseEngineDeps,
): Promise<BrowserUseConfirmationResult> {
  const tracker: BrowserTracker = {
    browserId: input.browserId ?? null,
    sessionId: input.sessionId,
  };
  const settle = () =>
    stopAndReadCost(deps, { browserId: tracker.browserId, sessionId: input.sessionId }, tracker);
  const error = async (detail: BrowserUseEngineDetail): Promise<BrowserUseConfirmationResult> => ({
    outcome: 'error',
    detail,
    sessionCostUsd: await settle(),
  });
  try {
    const message = await deps.api.queueSessionMessage(input.sessionId, {
      text: confirmationText(await deps.loadTask(CONFIRMATION_SKILL)),
      interrupt: false,
    });
    let queued = message.needsConfirmation
      ? await deps.api.confirmQueuedMessage(input.sessionId, message.id)
      : message;
    const deadline = deps.now().getTime() + QUEUE_DISPATCH_DEADLINE_MS;
    while (!queued.runId) {
      if (DEAD_QUEUE_STATUSES.has(queued.status)) return await error('run_cancelled');
      if (deps.now().getTime() >= deadline) return await error('timeout');
      await deps.sleep(POLL_INTERVAL_MS);
      queued = await deps.api.getQueuedMessage(input.sessionId, queued.id);
    }
    await deps.api.setSessionCostCap(input.sessionId, CONFIRMATION_RUN_MAX_COST_USD);
    const waited = await waitForRun(deps, queued.runId, tracker);
    if (waited.kind === 'timeout') return await error('timeout');
    const summary = await deps.api.getRun(queued.runId);
    if (waited.status === 'failed') return await error('run_failed');
    if (waited.status === 'cancelled') return await error('run_cancelled');
    const output = parseConfirmationOutput(structuredOutput(summary.output));
    if (!output) return await error('unreadable_output');
    const sessionCostUsd = await settle();
    if (!output.on_confirmation_page) {
      return { outcome: 'not_confirmed', costUsd: summary.totalCostUsd, sessionCostUsd };
    }
    return {
      outcome: 'confirmed',
      confirmationNumber: output.confirmation_number,
      costUsd: summary.totalCostUsd,
      sessionCostUsd,
    };
  } catch (err) {
    if (err instanceof BrowserUseApiError) return await error(apiErrorDetail(err));
    throw err;
  }
}
