import { z } from 'zod';
import {
  type BrowserUseApi,
  BrowserUseApiError,
  type BrowserUseRunEvent,
} from '../browser-use/client';
import {
  type BrowserTracker,
  type BrowserUseEngineDeps,
  CHECKOUT_KEEP_ALIVE_SECONDS,
  POLL_INTERVAL_MS,
  RUN_DEADLINE_MS,
  signupRunModel,
  stopAndReadCost,
  taskWithFacts,
  waitForRunUntil,
} from '../browser-use/engine';
import { resumeSessionRun } from '../browser-use/session-resume';
import { signupProviderHost } from '../consent';
import { paymentHandoffEnabled } from '../payment-handoff/flag';
import { beginPaymentHandoff } from '../payment-handoff/handoff';
import type { BusyInterval } from '../types';
import type { ActivationLinkRead } from './activation-link';
import { type ActivationOpen, openResolvedActivationLink } from './activation-open';
import {
  type CaptchaEvent,
  type CaptchaFeed,
  type CaptchaWatch,
  captchaEventFrom,
  foldCaptcha,
  screenshotFrom,
} from './captcha-watch';
import { decideGeneratedSignIn } from './generated-sign-in';
import type { DryRunIdentity, IdentityField } from './identity';
import { classifyDryRunGap, coverDryRunGap, registrationFields } from './page-fit';
import { detectPlatform } from './platforms';
import type { DetectedPlatform } from './types';

export const DRY_RUN_SKILL = 'auto-registration-browser-use-dry-run';
/** Per run, Browser Use session total, which includes the model. */
export const DEFAULT_DRY_RUN_CAP_USD = 5;
/** After the agent stops, how long a still-open solver may finish. */
export const CAPTCHA_WAIT_MS = 20_000;
const MAX_RESUMES = 3;
/** The post-activation sign-in task, plus one retry when that task still returns needs_sign_in. */
const SIGN_IN_ASKS = 2;

const PAY_SUBMIT = [
  'pay now',
  'confirm and pay',
  'complete registration',
  'submit registration',
  'submit order',
  'submit payment',
  'place order',
  'place booking',
  'buy now',
  'complete purchase',
  'purchase',
  'pay',
];

const OUTCOMES = [
  'reached_payment',
  'awaiting_email_code',
  'awaiting_sms_code',
  'awaiting_email_link',
  'needs_sign_in',
  'missing_field',
  'error',
] as const;

export const DRY_RUN_STATES = [
  'reached_payment',
  'captcha_solver_failed',
  'missing_field',
  'awaiting_field',
  'awaiting_code',
  'needs_sign_in',
  'pending_approval',
  'error',
] as const;

export type DryRunState = (typeof DRY_RUN_STATES)[number];
export type CodePause = 'awaiting_email_code' | 'awaiting_sms_code';
export type DryRunPause = CodePause | 'awaiting_email_link';

export interface DryRunResult {
  platform: DetectedPlatform;
  url: string;
  steps: string[];
  state: DryRunState;
  pause: CodePause | null;
  screenshots: string[];
  modelCostUsd: string | null;
  browserUseCostUsd: string | null;
  captcha: {
    vendor: CaptchaWatch['vendor'];
    solverSuccess: boolean | null;
    solveMs: number | null;
  };
  sessionId: string | null;
  runId: string | null;
  detail: string | null;
  /** A username generated for this site. Null when the email is the username. */
  accountUsername: string | null;
  /**
   * The browser the parent takes over when activation left a sign-in page.
   * Null on every other stop. The activation link is not this URL.
   */
  liveViewUrl: string | null;
  /** The Hale /l link when a payment handoff was minted. Null otherwise. */
  payLink: string | null;
}

export interface BrowserUseDryRunInput {
  url: string;
  identity: DryRunIdentity;
  capUsd: number;
  /** A code already in hand. Otherwise `readCode` is asked at the pause. */
  code: string | null;
  /** The registration page, when the caller already has it. The agent still opens the URL. */
  pageHtml?: string | null;
  busy?: readonly BusyInterval[];
  /** Answers already stored, such as a parent gender from a previous ask. */
  answers?: Readonly<Record<string, string>>;
  random?: (bytes: number) => Buffer;
  /**
   * False when this run did not store a generated password. The operator
   * identity's password is that credential, so this defaults to on.
   */
  generatedAccount?: boolean;
  /**
   * Set when this dry run belongs to a family. A payment stop then keeps the browser
   * and mints a /l link. Absent, the browser stops as it does today.
   */
  handoff?: {
    familyId: string;
    parentUserId: string;
    offerId: string | null;
    childId: string | null;
    programLabel: string | null;
  } | null;
}

export interface BrowserUseDryRunDeps {
  api: BrowserUseApi;
  /** Set when a payment stop should mint a /l link for `input.handoff`. */
  database?: import('@hale/db').Database;
  loadTask: (skill: string) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** Opens the CDP captcha feed. Tests pass a fake. The URL is a credential. */
  openCaptcha?: (cdpUrl: string) => CaptchaFeed;
  onPause?: (pause: { state: DryRunPause; sessionId: string; runId: string }) => void;
  readCode?: () => Promise<string | null>;
  /** One look for an activation email. Polled until a link or the timeout. */
  readActivationLink?: () => Promise<ActivationLinkRead>;
  /** Opens an allowed link in the run's browser. Unset uses that browser's CDP address. */
  openActivationLink?: (input: {
    url: string;
    providerHost: string;
    browserId: string;
  }) => Promise<ActivationOpen>;
  /**
   * The open page, read by code. When set, the agent's page_url cannot
   * authorize the password. Unset, tests may pass page_url.
   */
  readSignInPage?: (browserId: string) => Promise<string | null>;
  /** One answer for a field the page requires and the identity does not have. */
  readField?: (ask: { key: string; label: string }) => Promise<string | null>;
  /** The username just generated for this site's account. */
  onUsername?: (username: string) => void | Promise<void>;
  /** Values that must not appear in the result. The API key, when the caller has it. */
  secrets?: readonly string[];
}

/**
 * A step is a log line. Redact the whole line, then cut. Cutting first can keep
 * the start of a password or an activation link. hard rule #1.
 */
const STEP_LOG_MAX = 160;

const outputSchema = z
  .object({
    outcome: z.enum(OUTCOMES),
    detail: z.string().nullable(),
    page_url: z.string().nullable(),
    payment_details_entered: z.boolean(),
    steps: z.array(z.string()).max(40),
  })
  .strict();

type DryRunOutput = z.infer<typeof outputSchema>;

export const DRY_RUN_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'detail', 'page_url', 'payment_details_entered', 'steps'],
  properties: {
    outcome: { type: 'string', enum: [...OUTCOMES] },
    detail: { type: ['string', 'null'] },
    page_url: { type: ['string', 'null'] },
    payment_details_entered: { type: 'boolean' },
    steps: { type: 'array', items: { type: 'string' } },
  },
};

/** A control name that would pay or submit the registration. Checkout itself is the page we stop on. */
export function isPaySubmitName(name: string): boolean {
  const text = name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (text === 'submit waiver' || text === 'next' || text === 'checkout' || text === 'continue') {
    return false;
  }
  return PAY_SUBMIT.includes(text);
}

export function stepClicksPay(step: string): boolean {
  const text = step.trim().toLowerCase().replace(/\s+/g, ' ');
  const name = text.replace(/^(click|clicked|press|pressed|tap|tapped)\s+/, '');
  return isPaySubmitName(name);
}

export function readDryRunCapUsd(env: Record<string, string | undefined>): number | null {
  const raw = env.HALE_MAX_USD;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DRY_RUN_CAP_USD;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Worst case for one dry run, without a browser. The session cap is the whole
 * budget: Browser Use's reported total includes its model.
 */
export function dryCostEstimate(env: Record<string, string | undefined>):
  | {
      ok: true;
      dryCost: true;
      worstCaseUsd: string;
      browserUseMaxUsd: string;
      modelMaxUsd: string;
      capUsd: string;
      modelSpend: 'included_in_browser_use';
    }
  | { ok: false; refused: 'cap' } {
  const cap = readDryRunCapUsd(env);
  if (cap === null) return { ok: false, refused: 'cap' };
  const text = cap.toFixed(2);
  return {
    ok: true,
    dryCost: true,
    worstCaseUsd: text,
    browserUseMaxUsd: text,
    modelMaxUsd: '0.00',
    capUsd: text,
    modelSpend: 'included_in_browser_use',
  };
}

export function liveDryRunRefusal(
  env: Record<string, string | undefined>,
): 'ci' | 'vitest' | 'not_armed' | null {
  if (env.CI) return 'ci';
  if (env.VITEST) return 'vitest';
  if (env.AUTO_REGISTRATION_DRY_RUN_LIVE !== '1') return 'not_armed';
  return null;
}

const SECRET_ARG =
  /^--(password|passwd|card|cvv|cvc|pan|street|address|address-line|city|postal|state|province)(?:=|$)/i;

export function refusedSecretArg(argv: readonly string[]): boolean {
  return argv.some((arg) => SECRET_ARG.test(arg));
}

function money(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text.replace(/\b\d{13,19}\b/g, '[redacted]');
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  return out.slice(0, STEP_LOG_MAX);
}

function generatedCredentialReady(input: BrowserUseDryRunInput): boolean {
  return input.generatedAccount !== false && input.identity.account.password.length > 0;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** The reader's page wins. A throw, or no browser, is not a page. Nothing is logged. */
async function drySignInPage(
  deps: BrowserUseDryRunDeps,
  browserId: string | null,
  reported: string | null,
): Promise<string | null> {
  if (!deps.readSignInPage) return reported;
  if (!browserId) return null;
  try {
    return await deps.readSignInPage(browserId);
  } catch {
    return null;
  }
}

/**
 * One dry run on the production Browser Use path. Stops on the payment page.
 * A captcha waits for `BrowserUse.captchaSolverFinished`. An email or SMS code
 * pauses the same session. The browser stays up only while that code is outstanding.
 */
export async function runBrowserUseDryRun(
  input: BrowserUseDryRunInput,
  deps: BrowserUseDryRunDeps,
): Promise<DryRunResult> {
  const secrets = [
    input.identity.account.password,
    input.code ?? '',
    ...(deps.secrets ?? []),
  ].filter((secret) => secret.length > 0);
  const engine: BrowserUseEngineDeps = {
    api: deps.api,
    seeder: null,
    loadTask: deps.loadTask,
    sleep: deps.sleep,
    now: deps.now,
    captchaSolver: 'leave_on',
  };
  const tracker: BrowserTracker = {
    browserId: null,
    runId: null,
    sessionId: null,
    openedAt: deps.now(),
  };
  const captchaEvents: CaptchaEvent[] = [];
  const screenshots: string[] = [];
  const steps: string[] = [];
  const feeds: CaptchaFeed[] = [];
  let spent = 0;
  let resumes = 0;
  let held = input.code;
  let code: string | null = null;
  let captchaSolved = false;
  let pause: CodePause | null = null;
  let activationOpened = false;
  let signInAsks = 0;
  let liveView: string | null = null;
  let keepBrowser = false;
  let payLink: string | null = null;
  let done = false;
  const answers: Record<string, string> = { ...(input.answers ?? {}) };
  let heldUsername: string | null = input.identity.account.username ?? null;
  let notedUsername: string | null = null;
  const extra: IdentityField[] = [];
  const covered = new Set<string>();

  const rememberUsername = async (username: string | null) => {
    if (!username) return;
    heldUsername = username;
    if (!secrets.includes(username)) secrets.push(username);
    if (notedUsername === username) return;
    notedUsername = username;
    await deps.onUsername?.(username);
  };

  const absorb = (feed: CaptchaFeed | null) => {
    if (!feed) return;
    for (const event of feed.snapshot()) {
      captchaEvents.push(event);
      const shot = screenshotFrom(event.params, secrets);
      if (shot) screenshots.push(shot);
    }
  };

  const costs = async (): Promise<{ total: string | null; model: string | null }> => {
    const sessionId = tracker.sessionId;
    if (!sessionId) return { total: null, model: null };
    if (!keepBrowser) {
      await stopAndReadCost(
        engine,
        { browserId: tracker.browserId, sessionId, runId: tracker.runId },
        tracker,
      );
    }
    try {
      const cost = await deps.api.getSessionCost(sessionId);
      return { total: cost.totalCostUsd, model: cost.llmCostUsd };
    } catch {
      return { total: null, model: null };
    }
  };

  const finish = async (state: DryRunState, detail: string | null): Promise<DryRunResult> => {
    if (done) {
      return {
        platform: detectPlatform(input.url, '<html></html>'),
        url: input.url,
        steps: [],
        state: 'error',
        pause: null,
        screenshots: [],
        modelCostUsd: null,
        browserUseCostUsd: null,
        captcha: { vendor: 'none', solverSuccess: null, solveMs: null },
        sessionId: tracker.sessionId ?? null,
        runId: tracker.runId ?? null,
        detail: 'already_finished',
        accountUsername: null,
        liveViewUrl: null,
        payLink: null,
      };
    }
    done = true;
    for (const feed of feeds) feed.close();
    const preview = tracker.sessionId
      ? await deps.api
          .getSessionCost(tracker.sessionId)
          .then((cost) => ({ total: cost.totalCostUsd, model: cost.llmCostUsd }))
          .catch(() => ({ total: null as string | null, model: null as string | null }))
      : { total: null, model: null };
    const spentNow = money(preview.total);
    const over = spentNow !== null && spentNow > input.capUsd + 0.000_001;
    if (over) keepBrowser = false;
    const cost = await costs();
    const watch = foldCaptcha(captchaEvents);
    return {
      platform: detectPlatform(input.url, '<html></html>'),
      url: input.url,
      steps: unique(steps.map((step) => redact(step, secrets))),
      state: over ? 'error' : state,
      pause: state === 'awaiting_code' ? pause : null,
      screenshots: unique(screenshots),
      modelCostUsd: cost.model,
      browserUseCostUsd: cost.total,
      captcha: {
        vendor: watch.vendor,
        solverSuccess: watch.solverSuccess,
        solveMs: watch.solveMs,
      },
      sessionId: tracker.sessionId ?? null,
      runId: tracker.runId ?? null,
      detail: over ? 'over_cap' : detail === null ? null : redact(detail, secrets),
      accountUsername: heldUsername,
      liveViewUrl: state === 'needs_sign_in' && !over ? liveView : null,
      payLink: state === 'reached_payment' && !over ? payLink : null,
    };
  };

  /** The link we just opened is this account. A readable foreign page is not. */
  async function activationPageAllowsSignIn(): Promise<boolean> {
    const pageUrl = await drySignInPage(deps, tracker.browserId, null);
    if (!pageUrl) return true;
    return decideGeneratedSignIn({
      accountPageUrl: input.url,
      signInPageUrl: pageUrl,
      storedGeneratedAccount: true,
    }).signIn;
  }

  try {
    const skill = await deps.loadTask(DRY_RUN_SKILL);
    for (;;) {
      const room = Math.round((input.capUsd - spent) * 100) / 100;
      if (room <= 0) return await finish('error', 'over_cap');
      const base = registrationFields(input.identity, {
        html: input.pageHtml ?? null,
        busy: input.busy ?? [],
        now: deps.now(),
        answers,
        username: heldUsername,
        random: input.random,
      });
      const byName = new Map(base.map((field) => [field.name, field]));
      for (const field of extra) byName.set(field.name, field);
      const fields = [...byName.values()];
      await rememberUsername(
        fields.find((field) => field.name === 'account_username')?.value ?? null,
      );
      const busy = input.busy ?? [];
      const facts: Record<string, unknown> = {
        registration_url: input.url,
        fields,
        verification_code: code,
        verification_channel: code ? (pause === 'awaiting_sms_code' ? 'sms' : 'email') : null,
        captcha_solved: captchaSolved,
        ...(activationOpened ? { activation_opened: true } : {}),
        ...(signInAsks > 0 ? { generated_account_sign_in: true } : {}),
      };
      if (input.identity.waivers.terms) facts.site_terms = 'accepted';
      if (busy.length > 0) facts.busy = busy;
      const task = taskWithFacts(skill, facts);
      code = null;
      let runId: string;
      if (!tracker.sessionId) {
        const created = await deps.api.createRun({
          task,
          outputSchema: DRY_RUN_OUTPUT_SCHEMA,
          ...signupRunModel(),
          ...(paymentHandoffEnabled(input.handoff?.familyId)
            ? { browserSettings: { allowResizing: true } }
            : {}),
          keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
          agentmail: false,
          maxCostUsd: room,
        });
        runId = created.id;
        tracker.runId = created.id;
        tracker.sessionId = created.sessionId || null;
      } else {
        resumes += 1;
        if (resumes > MAX_RESUMES) return await finish('error', 'resume_cap');
        const resumed = await resumeSessionRun(
          engine,
          { ...tracker, runAttempted: false, turnTaken: false },
          {
            sessionId: tracker.sessionId,
            text: task,
            maxCostUsd: room,
            outputSchema: DRY_RUN_OUTPUT_SCHEMA,
          },
        );
        if (!resumed.ok) return await finish('error', resumed.detail);
        runId = resumed.runId;
        tracker.runId = resumed.runId;
      }

      let feed: CaptchaFeed | null = null;
      let solverFailed = false;
      const note = (event: CaptchaEvent) => {
        captchaEvents.push(event);
        const shot = screenshotFrom(event.params, secrets);
        if (shot) screenshots.push(shot);
        if (foldCaptcha(captchaEvents).solverSuccess === false) solverFailed = true;
      };
      const waited = await waitForRunUntil(
        engine,
        runId,
        deps.now().getTime() + RUN_DEADLINE_MS,
        tracker,
        {
          onEvent: async (event: BrowserUseRunEvent) => {
            steps.push(event.type);
            const parsed = captchaEventFrom({ type: event.type, data: event.data });
            if (parsed) note(parsed);
            const shot = screenshotFrom(event.data, secrets);
            if (shot) screenshots.push(shot);
            if (feed || !deps.openCaptcha) return;
            if (event.type !== 'browser.ready' && event.type !== 'browser.reattached') return;
            const browserId = event.data.browser_session_id;
            if (typeof browserId !== 'string' || browserId.length === 0) return;
            try {
              const browser = await deps.api.getBrowser(browserId);
              if (!browser.cdpUrl) return;
              feed = deps.openCaptcha(browser.cdpUrl);
              feeds.push(feed);
            } catch {
              // No CDP feed. A captcha mirrored onto the run events is still counted.
            }
          },
          afterPoll: async () => {
            absorb(feed);
            if (foldCaptcha(captchaEvents).solverSuccess === false) solverFailed = true;
            if (solverFailed) await deps.api.cancelRun(runId).catch(() => undefined);
          },
          halt: () => solverFailed,
        },
      );
      absorb(feed);
      const watchDeadline = deps.now().getTime() + CAPTCHA_WAIT_MS;
      while (foldCaptcha(captchaEvents).pending && deps.now().getTime() < watchDeadline) {
        await deps.sleep(POLL_INTERVAL_MS);
        absorb(feed);
      }
      const watch = foldCaptcha(captchaEvents);
      let costKnown = false;
      if (tracker.sessionId) {
        try {
          const cost = await deps.api.getSessionCost(tracker.sessionId);
          const total = money(cost.totalCostUsd);
          if (total !== null) {
            spent = total;
            costKnown = true;
          }
        } catch {
          costKnown = false;
        }
      }
      if (watch.solverSuccess === false || solverFailed || watch.pending) {
        if (waited.kind !== 'terminal') await deps.api.cancelRun(runId).catch(() => undefined);
        const unfinished = watch.pending && watch.solverSuccess !== false && !solverFailed;
        return await finish(
          'captcha_solver_failed',
          unfinished ? 'captcha_unfinished' : 'captcha_solver_failed',
        );
      }
      if (waited.liveViewUrl) liveView = waited.liveViewUrl;
      if (waited.kind === 'timeout') {
        await deps.api.cancelRun(runId).catch(() => undefined);
        return await finish('error', 'timeout');
      }
      if (waited.status === 'failed') return await finish('error', 'run_failed');
      if (waited.status === 'cancelled') return await finish('error', 'run_cancelled');

      const summary = await deps.api.getRun(runId);
      const parsed = outputSchema.safeParse(summary.output);
      if (!parsed.success) return await finish('error', 'unreadable_output');
      const output: DryRunOutput = parsed.data;
      for (const step of output.steps) steps.push(step);
      if (output.payment_details_entered || output.steps.some((step) => stepClicksPay(step))) {
        return await finish('error', 'payment_entered');
      }
      if (output.outcome === 'reached_payment') {
        if (
          paymentHandoffEnabled(input.handoff?.familyId) &&
          input.handoff &&
          deps.database &&
          liveView
        ) {
          try {
            const begun = await beginPaymentHandoff(deps.database, {
              familyId: input.handoff.familyId,
              parentUserId: input.handoff.parentUserId,
              offerId: input.handoff.offerId,
              childId: input.handoff.childId,
              lane: 'dry_run',
              providerHost: signupProviderHost(new URL(input.url).hostname),
              programLabel: input.handoff.programLabel,
              registrationUrl: input.url,
              quotedCents: null,
              liveViewUrl: liveView,
              browserId: tracker.browserId,
              sessionId: tracker.sessionId,
              runId,
              holdExpiresAt: null,
              sessionStartsAt: null,
              sessionEndsAt: null,
              now: deps.now(),
            });
            if (begun.status === 'minted' || begun.status === 'reused') {
              keepBrowser = true;
              if (begun.status === 'minted') payLink = begun.url;
            }
          } catch (err) {
            keepBrowser = false;
            console.error(
              { error: err instanceof Error ? err.name : 'unknown' },
              'payment handoff: dry run did not mint',
            );
          }
        }
        return await finish('reached_payment', null);
      }
      if (output.outcome === 'needs_sign_in') {
        if (
          !activationOpened ||
          !tracker.sessionId ||
          !generatedCredentialReady(input) ||
          signInAsks >= SIGN_IN_ASKS
        ) {
          keepBrowser = true;
          return await finish('needs_sign_in', 'login_wall');
        }
        if (!costKnown) return await finish('error', 'cost_unread');
        if (spent > input.capUsd + 0.000_001) return await finish('error', 'over_cap');
        const pageUrl = await drySignInPage(deps, tracker.browserId, output.page_url);
        const decision = decideGeneratedSignIn({
          accountPageUrl: input.url,
          signInPageUrl: pageUrl,
          storedGeneratedAccount: true,
        });
        if (!decision.signIn) {
          keepBrowser = true;
          return await finish('needs_sign_in', 'login_wall');
        }
        signInAsks += 1;
        continue;
      }
      if (output.outcome === 'missing_field') {
        const detail = output.detail ?? 'missing_field';
        const gap = classifyDryRunGap(detail);
        const key = gap.kind === 'ask' ? gap.key : gap.kind;
        if (covered.has(key) || !tracker.sessionId) {
          return await finish('missing_field', detail);
        }
        if (!costKnown) return await finish('error', 'cost_unread');
        if (spent > input.capUsd + 0.000_001) return await finish('error', 'over_cap');
        if (gap.kind === 'ask' && !answers[gap.key]?.trim()) {
          const given = (await deps.readField?.({ key: gap.key, label: gap.label })) ?? null;
          if (given?.trim()) answers[gap.key] = given.trim();
        }
        const cover = coverDryRunGap({
          detail,
          identity: input.identity,
          html: input.pageHtml ?? null,
          busy: input.busy ?? [],
          now: deps.now(),
          answers,
          heldUsername,
          random: input.random,
        });
        covered.add(key);
        if (cover.awaiting) return await finish('awaiting_field', cover.awaiting);
        if (cover.fields.length === 0) return await finish('missing_field', detail);
        extra.push(...cover.fields);
        await rememberUsername(cover.username);
        continue;
      }
      if (output.outcome === 'awaiting_email_link') {
        const sessionId = tracker.sessionId;
        if (!sessionId) return await finish('error', 'no_session');
        if (!costKnown) return await finish('error', 'cost_unread');
        if (spent > input.capUsd + 0.000_001) return await finish('error', 'over_cap');
        deps.onPause?.({ state: 'awaiting_email_link', sessionId, runId });
        if (activationOpened) return await finish('error', 'activation_link_timeout');
        const providerHost = signupProviderHost(new URL(input.url).hostname);
        const opened = await openResolvedActivationLink({
          ...(deps.readActivationLink ? { read: deps.readActivationLink } : {}),
          providerHost,
          browserId: tracker.browserId,
          sleep: deps.sleep,
          now: deps.now,
          ...(deps.openActivationLink ? { open: deps.openActivationLink } : {}),
          getCdpUrl: async (browserId) => (await deps.api.getBrowser(browserId)).cdpUrl ?? null,
        });
        if (!opened.ok) {
          if (opened.detail === 'pending_approval') {
            return await finish('pending_approval', 'pending_approval');
          }
          if (opened.detail === 'account_approved') {
            if (generatedCredentialReady(input) && tracker.sessionId) {
              activationOpened = true;
              signInAsks = 1;
              continue;
            }
            return await finish('needs_sign_in', 'account_approved');
          }
          return await finish('error', opened.detail);
        }
        secrets.push(opened.url);
        activationOpened = true;
        if (generatedCredentialReady(input) && (await activationPageAllowsSignIn())) {
          signInAsks = 1;
        }
        continue;
      }
      if (output.outcome === 'awaiting_email_code' || output.outcome === 'awaiting_sms_code') {
        pause = output.outcome;
        const sessionId = tracker.sessionId;
        if (!sessionId) return await finish('error', 'no_session');
        if (!costKnown) return await finish('error', 'cost_unread');
        if (spent > input.capUsd + 0.000_001) return await finish('error', 'over_cap');
        deps.onPause?.({ state: pause, sessionId, runId });
        const next = held ?? (await deps.readCode?.()) ?? null;
        held = null;
        if (!next) {
          keepBrowser = true;
          return await finish('awaiting_code', pause);
        }
        code = next;
        secrets.push(next);
        continue;
      }
      if (output.outcome === 'error' && output.detail === 'captcha') {
        if (watch.solverSuccess === true && !captchaSolved) {
          if (!tracker.sessionId) return await finish('error', 'no_session');
          if (!costKnown) return await finish('error', 'cost_unread');
          captchaSolved = true;
          pause = null;
          continue;
        }
        return await finish('captcha_solver_failed', 'captcha_solver_failed');
      }
      return await finish('error', output.detail ?? 'error');
    }
  } catch (error) {
    const detail =
      error instanceof BrowserUseApiError
        ? `api_${error.status}`
        : error instanceof Error
          ? error.name
          : 'error';
    return await finish('error', detail);
  }
}
