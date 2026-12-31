import type {
  BrowserUseApi,
  BrowserUseQueuedMessage,
  BrowserUseRunRequest,
  BrowserUseRunSummary,
  BrowserUseSessionCost,
} from '../browser-use/client';
import { BROWSER_USE_LIVE_VIEW_HOST } from '../browser-use/live-view';
import type { PortalStep, PortalView } from './fake-portal';

/**
 * VIL-877 · the Browser Use client, answered from the fake portal.
 * No request leaves the process. An SMS-code or captcha resume stays `pending` with
 * `needsConfirmation: false` until `confirmQueuedMessage` — that is the API behaviour
 * VIL-897 is fixing. A sign-in resume dispatches, which is the path that already continues.
 */
export const JOURNEY_LIVE_VIEW_URL = `https://${BROWSER_USE_LIVE_VIEW_HOST}/session/journey`;

const HELD_STEPS = new Set<PortalStep>(['code', 'captcha']);

interface StoredRun {
  sessionId: string;
  output: Record<string, unknown>;
  eventsSent: boolean;
}

export class JourneyBrowserUse {
  readonly tasks: string[] = [];
  readonly confirms: number[] = [];
  private n = 0;
  private browserId = 'browser-0';
  private sessionId = 'session-0';
  private lastStep: PortalStep | null = null;
  private readonly runs = new Map<string, StoredRun>();
  private readonly messages = new Map<number, BrowserUseQueuedMessage>();

  constructor(private readonly readOutput: () => Promise<Record<string, unknown>>) {}

  api(): BrowserUseApi {
    return {
      createProfile: async () => ({ id: `profile-${++this.n}` }),
      deleteProfile: async () => {},
      createBrowser: async () => {
        this.n += 1;
        this.browserId = `browser-${this.n}`;
        this.sessionId = `session-${this.n}`;
        return { id: this.browserId, cdpUrl: 'ws://127.0.0.1/cdp' };
      },
      getBrowser: async (browserId) => ({
        id: browserId,
        cdpUrl: null,
        solveCaptchas: true,
        recordingAvailable: null,
        recordingReady: false,
      }),
      browserForSession: async () => this.browserId,
      stopBrowser: async () => {},
      createRun: (input) => this.createRun(input),
      getRunStatus: async () => 'completed',
      getRun: async (runId) => this.summary(runId),
      getRunEvents: async (runId) => this.events(runId),
      cancelRun: async () => {},
      getSessionCost: async (sessionId) => this.cost(sessionId),
      queueSessionMessage: (sessionId) => this.queue(sessionId),
      confirmQueuedMessage: (sessionId, messageId) => this.confirm(sessionId, messageId),
      getQueuedMessage: async (_sessionId, messageId) => {
        const message = this.messages.get(messageId);
        if (!message) throw new Error(`journey stub has no queued message ${messageId}`);
        return message;
      },
      setSessionCostCap: async () => {},
    };
  }

  private async createRun(input: BrowserUseRunRequest): Promise<{ id: string; sessionId: string }> {
    this.tasks.push(input.task);
    const sessionId = input.sessionId ?? this.sessionId;
    const id = await this.startRun(sessionId);
    return { id, sessionId };
  }

  private async startRun(sessionId: string): Promise<string> {
    const output = await this.readOutput();
    this.lastStep = heldStep(output);
    const id = `run-${++this.n}`;
    this.runs.set(id, { sessionId, output, eventsSent: false });
    return id;
  }

  /**
   * A code or captcha turn stays pending until Hale confirms it. A sign-in turn dispatches
   * a run against whatever the portal shows now.
   */
  private async queue(sessionId: string): Promise<BrowserUseQueuedMessage> {
    const id = ++this.n;
    if (this.lastStep !== null && HELD_STEPS.has(this.lastStep)) {
      const pending: BrowserUseQueuedMessage = {
        id,
        sessionId,
        runId: null,
        status: 'pending',
        needsConfirmation: false,
      };
      this.messages.set(id, pending);
      return pending;
    }
    const runId = await this.startRun(sessionId);
    const dispatched: BrowserUseQueuedMessage = {
      id,
      sessionId,
      runId,
      status: 'consumed',
      needsConfirmation: false,
    };
    this.messages.set(id, dispatched);
    return dispatched;
  }

  private async confirm(sessionId: string, messageId: number): Promise<BrowserUseQueuedMessage> {
    const message = this.messages.get(messageId);
    if (!message) throw new Error(`journey stub has no queued message ${messageId}`);
    this.confirms.push(messageId);
    const runId = message.runId ?? (await this.startRun(sessionId));
    const confirmed: BrowserUseQueuedMessage = {
      ...message,
      runId,
      status: 'consumed',
      needsConfirmation: false,
    };
    this.messages.set(messageId, confirmed);
    return confirmed;
  }

  private summary(runId: string): BrowserUseRunSummary {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`journey stub has no run ${runId}`);
    return {
      id: runId,
      status: 'completed',
      sessionId: run.sessionId,
      output: run.output,
      error: null,
      totalCostUsd: '0.010000',
    };
  }

  private events(runId: string): {
    events: { id: number; type: string; data: Record<string, unknown> }[];
    nextAfter: number | null;
  } {
    const run = this.runs.get(runId);
    if (!run || run.eventsSent) return { events: [], nextAfter: null };
    run.eventsSent = true;
    return {
      events: [
        {
          id: 1,
          type: 'browser.ready',
          data: {
            live_view_url: JOURNEY_LIVE_VIEW_URL,
            browser_session_id: this.browserId,
          },
        },
      ],
      nextAfter: null,
    };
  }

  private cost(sessionId: string): BrowserUseSessionCost {
    return {
      sessionId,
      numRuns: 1,
      llmCostUsd: '0.000000',
      searchCostUsd: '0.000000',
      browserCostUsd: '0.010000',
      proxyCostUsd: '0.000000',
      proxyUsedMb: '0.000000',
      totalCostUsd: '0.010000',
    };
  }
}

function heldStep(output: Record<string, unknown>): PortalStep | null {
  if (output.detail === 'captcha') return 'captcha';
  if (output.detail === 'verification_code') return 'code';
  if (output.detail === 'login_wall' || output.outcome === 'needs_login') return 'sign_in';
  if (output.outcome === 'reached_checkout') return 'checkout';
  return null;
}

export function outputFor(view: PortalView): Record<string, unknown> {
  const wall = wallOutput(view.step);
  return {
    outcome: wall.outcome,
    detail: wall.detail,
    choice_index: view.step === 'checkout' ? 0 : null,
    checkout_url: view.step === 'checkout' ? view.checkoutUrl : null,
    cart_total_cents: view.step === 'checkout' ? view.totalCents : null,
    cart_currency: view.step === 'checkout' ? 'cad' : null,
    hold_minutes: view.step === 'checkout' ? 15 : null,
    saved_card_on_file: false,
    security_code_required: false,
    payment_details_entered: false,
    password_rejection_message: null,
    password_rule: null,
    site_choices: [],
    seats_open: null,
    fees: null,
    cart_read:
      view.step === 'checkout'
        ? {
            provider_course_id: view.courseId,
            session_label: view.sessionLabel,
            session_date: view.sessionDate,
            session_time: view.sessionTime,
            participant_first_name: view.childFirst,
            line_count: view.lineCount,
            quantity: view.quantity,
          }
        : null,
  };
}

function wallOutput(step: PortalStep): { outcome: string; detail: string } {
  if (step === 'sign_in') return { outcome: 'needs_login', detail: 'login_wall' };
  if (step === 'code') return { outcome: 'needs_human', detail: 'verification_code' };
  if (step === 'captcha') return { outcome: 'needs_human', detail: 'captcha' };
  return { outcome: 'reached_checkout', detail: 'none' };
}
