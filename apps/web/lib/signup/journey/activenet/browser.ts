import type {
  BrowserUseApi,
  BrowserUseQueuedMessage,
  BrowserUseRunRequest,
  BrowserUseRunSummary,
  BrowserUseSessionCost,
} from '../../browser-use/client';
import { BROWSER_USE_LIVE_VIEW_HOST } from '../../browser-use/live-view';
import type { ActiveNetPortal } from './portal';
import { type ActiveNetStep, type ActiveNetView, readFlowPage } from './read';

/**
 * VIL-877a · the Browser Use client, answered from the ActiveNet fixture.
 * No request leaves the process. A code or captcha resume stays pending until
 * Hale confirms it. A sign-in resume dispatches. Nothing here returns paid:
 * enrollment stops on the payment page.
 */
export const ACTIVE_NET_LIVE_VIEW_URL = `https://${BROWSER_USE_LIVE_VIEW_HOST}/session/activenet`;

const HELD_STEPS = new Set<ActiveNetStep>(['account_captcha', 'checkout_captcha', 'sms_code']);

interface StoredRun {
  sessionId: string;
  output: Record<string, unknown>;
  eventsSent: boolean;
}

export class ActiveNetBrowser {
  readonly tasks: string[] = [];
  readonly confirms: number[] = [];
  private n = 0;
  private browserId = 'browser-0';
  private sessionId = 'session-0';
  private lastStep: ActiveNetStep | null = null;
  private readonly runs = new Map<string, StoredRun>();
  private readonly messages = new Map<number, BrowserUseQueuedMessage>();

  constructor(private readonly portal: ActiveNetPortal) {}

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
        if (!message) throw new Error(`activenet stub has no queued message ${messageId}`);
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
    const view = readFlowPage(await this.portal.get('/flow'));
    this.lastStep = view.step;
    const id = `run-${++this.n}`;
    this.runs.set(id, { sessionId, output: outputFor(view), eventsSent: false });
    return id;
  }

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
    if (!message) throw new Error(`activenet stub has no queued message ${messageId}`);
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
    if (!run) throw new Error(`activenet stub has no run ${runId}`);
    return {
      id: runId,
      status: 'completed',
      sessionId: run.sessionId,
      output: run.output,
      error: null,
      totalCostUsd: '0.000000',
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
            live_view_url: ACTIVE_NET_LIVE_VIEW_URL,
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
      browserCostUsd: '0.000000',
      proxyCostUsd: '0.000000',
      proxyUsedMb: '0.000000',
      totalCostUsd: '0.000000',
    };
  }
}

function outputFor(view: ActiveNetView): Record<string, unknown> {
  const wall = wallOutput(view.step);
  const payment = view.step === 'payment';
  return {
    outcome: wall.outcome,
    detail: wall.detail,
    choice_index: payment ? 0 : null,
    checkout_url: payment ? view.checkoutUrl : null,
    cart_total_cents: payment ? view.totalCents : null,
    cart_currency: payment ? view.currency : null,
    hold_minutes: payment ? view.holdMinutes : null,
    saved_card_on_file: false,
    security_code_required: false,
    payment_details_entered: false,
    password_rejection_message: null,
    password_rule: null,
    site_choices: [],
    seats_open: null,
    fees: null,
    cart_read: payment
      ? {
          provider_course_id: view.activityNumber,
          session_label: view.activityName,
          session_date: view.sessionDate,
          session_time: view.sessionTime,
          participant_first_name: view.childFirst,
          line_count: 1,
          quantity: 1,
        }
      : null,
  };
}

function wallOutput(step: ActiveNetStep): { outcome: string; detail: string } {
  if (step === 'account_captcha' || step === 'checkout_captcha') {
    return { outcome: 'needs_human', detail: 'captcha' };
  }
  if (step === 'sms_code') return { outcome: 'needs_human', detail: 'verification_code' };
  if (step === 'session_timeout') return { outcome: 'needs_login', detail: 'login_wall' };
  if (step === 'sold_out') return { outcome: 'sold_out', detail: 'none' };
  if (step === 'waitlist') return { outcome: 'waitlist', detail: 'none' };
  if (step === 'queue') return { outcome: 'needs_human', detail: 'waiting_room' };
  return { outcome: 'reached_checkout', detail: 'none' };
}
