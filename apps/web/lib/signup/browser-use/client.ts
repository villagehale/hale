/**
 * Minimal REST client for Browser Use Cloud API v4 (US region).
 *
 * Auth is the `X-Browser-Use-API-Key` header, read from BROWSER_USE_API_KEY on
 * the server only. `fetch` is injected so tests drive recorded fixtures and no
 * request leaves the process. Live-view and CDP URLs it returns are credentials:
 * never log them and never write them to audit rows.
 */
export const BROWSER_USE_API_KEY_ENV = 'BROWSER_USE_API_KEY';
export const BROWSER_USE_API_BASE = 'https://api.browser-use.com/api/v4';

export type BrowserUseRunStatus =
  | 'queued'
  | 'dispatching'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const TERMINAL_RUN_STATUSES: readonly BrowserUseRunStatus[] = [
  'completed',
  'failed',
  'cancelled',
];

/** V4 model ids Hale pins. The API default is also Luna, but Hale never relies on it. */
export type BrowserUseModel = 'gpt-6-luna';

/**
 * Provider-native params forwarded unchanged. For Luna the path is
 * `reasoning.effort`: none, low, medium, high, xhigh or max.
 */
export interface BrowserUseModelParams {
  reasoning: { effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
}

export interface BrowserUseRunRequest {
  task: string;
  outputSchema: Record<string, unknown>;
  model: BrowserUseModel;
  modelParams: BrowserUseModelParams;
  sessionId?: string;
  /**
   * `proxyCountryCode: null` runs without Browser Use's residential proxy; the
   * API defaults to a US residential proxy when the field is omitted.
   */
  browserSettings?: { profileId: string; record: boolean; proxyCountryCode: string | null };
  keepAlive?: number;
  agentmail: false;
  maxCostUsd: number;
  /** Run-scoped secrets the agent types by alias. Never logged. */
  secretBindings?: BrowserUseSecretBinding[];
}

/**
 * VIL-880. Hale never solves a captcha on a parent's signup: the parent does, on the live
 * browser. Browser Use solves them by itself unless it is told not to, so a signup browser
 * is created with this. The operator dry-run is the exception: it omits the field so the
 * API default (solver on) stays, and it must not send `solveCaptchas: false`. A project
 * that may not set the field on a run is answered 422.
 */
const NO_CAPTCHA_SOLVER = { solveCaptchas: false } as const;
const UNPROCESSABLE = 422;

/** A credential typed by alias, only into fields on `allowedDomains`. */
export interface BrowserUseSecretBinding {
  alias: string;
  source: { type: 'inline'; value: string };
  allowedDomains: string[];
}

export interface BrowserUseRunSummary {
  id: string;
  status: BrowserUseRunStatus;
  sessionId: string;
  output: unknown;
  error: string | null;
  totalCostUsd: string | null;
}

/** GET /sessions/{id}/cost. Fixed-6-decimal strings. totalCostUsd includes browser and proxy. */
export interface BrowserUseSessionCost {
  sessionId: string;
  numRuns: number;
  llmCostUsd: string;
  searchCostUsd: string;
  browserCostUsd: string;
  proxyCostUsd: string;
  proxyUsedMb: string;
  totalCostUsd: string;
}

export type BrowserUseQueueStatus =
  | 'pending'
  | 'dispatching'
  | 'consumed'
  | 'cancelled'
  | 'superseded'
  | 'failed';

/**
 * One message on a V4 session queue. `runId` is set once it dispatches.
 * `needsConfirmation` holds the turn until the caller authorizes another charged run.
 */
export interface BrowserUseQueuedMessage {
  id: number;
  sessionId: string;
  runId: string | null;
  status: BrowserUseQueueStatus;
  needsConfirmation: boolean;
}

export interface BrowserUseRunEvent {
  id: number;
  type: string;
  data: Record<string, unknown>;
}

export interface BrowserUseApi {
  createProfile(input: { name: string; userId: string }): Promise<{ id: string }>;
  deleteProfile(profileId: string): Promise<void>;
  createBrowser(input: {
    profileId: string;
    timeoutMinutes: number;
    proxyCountryCode: string | null;
  }): Promise<{
    id: string;
    cdpUrl: string | null;
  }>;
  /**
   * GET /browsers/{id}. `cdpUrl` is a credential: never logged, never stored. `solveCaptchas`
   * is the setting in effect, or null when the answer does not say.
   */
  getBrowser(browserId: string): Promise<{
    id: string;
    cdpUrl: string | null;
    solveCaptchas: boolean | null;
  }>;
  /**
   * The active browser for this agent session, or null when the list has none.
   * `cdpUrl` and `liveUrl` on the list are credentials and are not returned.
   */
  browserForSession(sessionId: string): Promise<string | null>;
  stopBrowser(browserId: string): Promise<void>;
  createRun(input: BrowserUseRunRequest): Promise<{ id: string; sessionId: string }>;
  getRunStatus(runId: string): Promise<BrowserUseRunStatus>;
  getRun(runId: string): Promise<BrowserUseRunSummary>;
  getRunEvents(
    runId: string,
    after: number,
  ): Promise<{ events: BrowserUseRunEvent[]; nextAfter: number | null }>;
  cancelRun(runId: string): Promise<void>;
  /** Everything the session cost so far, browser time and proxy included. */
  getSessionCost(sessionId: string): Promise<BrowserUseSessionCost>;
  /** POST /sessions/{id}/queue: the next turn of the same session and browser. */
  queueSessionMessage(
    sessionId: string,
    input: { text: string; interrupt: boolean },
  ): Promise<BrowserUseQueuedMessage>;
  /** Authorizes a held turn. Browser Use rejects this combined with text. */
  confirmQueuedMessage(sessionId: string, messageId: number): Promise<BrowserUseQueuedMessage>;
  getQueuedMessage(sessionId: string, messageId: number): Promise<BrowserUseQueuedMessage>;
  /** PATCH /sessions/{id}/cost-cap: caps the session's active run. */
  setSessionCostCap(sessionId: string, maxCostUsd: number): Promise<void>;
}

export class BrowserUseApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`browser use ${path} answered ${status}`);
    this.name = 'BrowserUseApiError';
  }
}

/** Browser Use would not turn its captcha solver off for a run, or did not. */
export class CaptchaSolverNotOff extends BrowserUseApiError {
  override name = 'CaptchaSolverNotOff';
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function browserUseApi(options: {
  apiKey: string;
  fetch: FetchLike;
  baseUrl?: string;
  /**
   * Unset keeps the signup default: send `solveCaptchas: false`. `true` is the operator
   * dry-run. The field is then omitted, on the browser and on a run's browser settings,
   * so Browser Use's default solver stays on.
   */
  solveCaptchas?: boolean;
}): BrowserUseApi {
  const base = (options.baseUrl ?? BROWSER_USE_API_BASE).replace(/\/+$/, '');
  const solverOff = options.solveCaptchas !== true;
  const solverSettings = solverOff ? NO_CAPTCHA_SOLVER : {};
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await options.fetch(`${base}${path}`, {
      method,
      headers: {
        'X-Browser-Use-API-Key': options.apiKey,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new BrowserUseApiError(response.status, path.split('?')[0] ?? path);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  };
  const id = (value: string) => encodeURIComponent(value);
  return {
    async createProfile(input) {
      const profile = await call<{ id: string }>('POST', '/profiles', input);
      return { id: profile.id };
    },
    async deleteProfile(profileId) {
      try {
        await call('DELETE', `/profiles/${id(profileId)}`);
      } catch (error) {
        // Already gone. Callers that treat every throw as "still there" would
        // keep the sealed login forever.
        if (error instanceof BrowserUseApiError && error.status === 404) return;
        throw error;
      }
    },
    async createBrowser(input) {
      const browser = await call<{ id: string; cdpUrl?: string | null }>('POST', '/browsers', {
        profileId: input.profileId,
        timeout: input.timeoutMinutes,
        proxyCountryCode: input.proxyCountryCode,
        enableRecording: false,
        ...solverSettings,
      });
      return { id: browser.id, cdpUrl: browser.cdpUrl ?? null };
    },
    async getBrowser(browserId) {
      const browser = await call<{
        id: string;
        cdpUrl?: string | null;
        solveCaptchas?: boolean;
      }>('GET', `/browsers/${id(browserId)}`);
      return {
        id: browser.id,
        cdpUrl: browser.cdpUrl ?? null,
        solveCaptchas: browser.solveCaptchas ?? null,
      };
    },
    async browserForSession(sessionId) {
      const query = new URLSearchParams({
        agentSessionId: sessionId,
        filterBy: 'active',
        pageSize: '10',
        pageNumber: '1',
      });
      const page = await call<{ items?: Array<{ id?: unknown; status?: unknown }> }>(
        'GET',
        `/browsers?${query.toString()}`,
      );
      const match = (page.items ?? []).find(
        (item) => item.status === 'active' && typeof item.id === 'string' && item.id.length > 0,
      );
      return typeof match?.id === 'string' ? match.id : null;
    },
    async stopBrowser(browserId) {
      await call('PATCH', `/browsers/${id(browserId)}`, { action: 'stop' });
    },
    async createRun(input) {
      const { browserSettings } = input;
      try {
        const run = await call<{ id: string; sessionId: string }>('POST', '/runs', {
          ...input,
          ...(browserSettings
            ? { browserSettings: { ...browserSettings, ...solverSettings } }
            : {}),
        });
        return { id: run.id, sessionId: run.sessionId };
      } catch (error) {
        // A 422 is the captcha-solver refusal only when this run asked for a browser
        // with the solver off. A follow-up on an existing session sends no browserSettings,
        // so its 422 is a plain refusal of the turn. The dry-run leaves the solver on and
        // does not treat a 422 as that refusal.
        if (
          solverOff &&
          browserSettings &&
          error instanceof BrowserUseApiError &&
          error.status === UNPROCESSABLE
        ) {
          throw new CaptchaSolverNotOff(error.status, error.path);
        }
        throw error;
      }
    },
    async getRunStatus(runId) {
      const status = await call<{ status: BrowserUseRunStatus }>(
        'GET',
        `/runs/${id(runId)}/status`,
      );
      return status.status;
    },
    async getRun(runId) {
      const run = await call<BrowserUseRunSummary>('GET', `/runs/${id(runId)}`);
      return {
        id: run.id,
        status: run.status,
        sessionId: run.sessionId,
        output: run.output ?? null,
        error: run.error ?? null,
        totalCostUsd: run.totalCostUsd ?? null,
      };
    },
    async getRunEvents(runId, after) {
      const page = await call<{ events?: BrowserUseRunEvent[]; nextAfter?: number | null }>(
        'GET',
        `/runs/${id(runId)}/events?after=${after}&include_output=false`,
      );
      return { events: page.events ?? [], nextAfter: page.nextAfter ?? null };
    },
    async cancelRun(runId) {
      await call('POST', `/runs/${id(runId)}/cancel`);
    },
    async getSessionCost(sessionId) {
      return await call<BrowserUseSessionCost>('GET', `/sessions/${id(sessionId)}/cost`);
    },
    async queueSessionMessage(sessionId, input) {
      const message = await call<BrowserUseQueuedMessage>(
        'POST',
        `/sessions/${id(sessionId)}/queue`,
        { text: input.text, interrupt: input.interrupt },
      );
      return queued(message);
    },
    async confirmQueuedMessage(sessionId, messageId) {
      const message = await call<BrowserUseQueuedMessage>(
        'POST',
        `/sessions/${id(sessionId)}/queue`,
        { confirmInputId: messageId },
      );
      return queued(message);
    },
    async getQueuedMessage(sessionId, messageId) {
      const message = await call<BrowserUseQueuedMessage>(
        'GET',
        `/sessions/${id(sessionId)}/queue/${messageId}`,
      );
      return queued(message);
    },
    async setSessionCostCap(sessionId, maxCostUsd) {
      await call('PATCH', `/sessions/${id(sessionId)}/cost-cap`, { maxCostUsd });
    },
  };
}

function queued(message: BrowserUseQueuedMessage): BrowserUseQueuedMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    runId: message.runId ?? null,
    status: message.status,
    needsConfirmation: message.needsConfirmation === true,
  };
}

export type BrowserUseApiFromEnv =
  | { api: BrowserUseApi; skipped: null; missing: [] }
  | { api: null; skipped: 'not_configured'; missing: [typeof BROWSER_USE_API_KEY_ENV] };

/** The key is unset today, so this names its absence instead of returning a no-op. */
export function browserUseApiFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): BrowserUseApiFromEnv {
  const apiKey = (env[BROWSER_USE_API_KEY_ENV] ?? '').trim();
  if (!apiKey) return { api: null, skipped: 'not_configured', missing: [BROWSER_USE_API_KEY_ENV] };
  return { api: browserUseApi({ apiKey, fetch: fetchImpl }), skipped: null, missing: [] };
}
