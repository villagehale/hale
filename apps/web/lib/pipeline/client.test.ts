import type Anthropic from '@anthropic-ai/sdk';
import { resolveTaskRoute } from '@hale/agent';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CRON_SWEEP_CLIENT_OPTIONS,
  FIRST_PASS_HAIKU_BUDGET,
  GEMINI_BACKGROUND_ROUTE,
  HOT_SMS_CLIENT_OPTIONS,
  budgetedAiGateway,
  budgetedFirstPassEscalation,
  firstPassEscalationRoute,
  geminiBackgroundEnv,
  pipelineClient,
} from './client';
import {
  GOOGLE_CONTENT_PROVIDERS,
  type ProviderClearance,
  ProviderClearanceError,
  clearForProvider,
} from './provider-clearance';

/**
 * The SMS hot-path budget, read off the constructed client rather than off the constant,
 * because the constant being right proves nothing if the factory does not apply it.
 *
 * A texted turn that times out is requeued, so this budget can afford to be generous —
 * a late real reply beats a fast wrong one. The spoken-turn client that used to sit
 * beside it is gone with ConversationRelay.
 */
describe('the anthropic client budgets', () => {
  beforeAll(() => {
    process.env.GEMINI_API_KEY = 'AQ.test-not-used-no-request-is-made';
  });

  const asClient = (c: unknown) => c as Anthropic;

  it('applies the SMS budget, including the one retry a queued turn can afford', () => {
    const sms = asClient(pipelineClient());
    expect(sms.timeout).toBe(HOT_SMS_CLIENT_OPTIONS.timeout);
    expect(sms.maxRetries).toBe(HOT_SMS_CLIENT_OPTIONS.maxRetries);
  });

  it('leaves the reviewer its measured headroom — a draft must not be lost to the clock', () => {
    // The reviewer inside a propose_* draft runs on the pipeline client. Measured
    // 2026-08-20: 6.5s and 6.9s per request against claude-sonnet-5. Rule #3 makes it
    // non-optional, so its budget has to clear that with room.
    expect(asClient(pipelineClient()).timeout).toBeGreaterThan(14_000);
  });

  it('hands back the same cached instance', () => {
    expect(pipelineClient()).toBe(pipelineClient());
  });

  it('pins the email-alert and Kat classifier route to Gemini 4 hydrogen', () => {
    const env = geminiBackgroundEnv({
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:us.anthropic.claude-sonnet-4-6',
      GEMINI_API_KEY: 'AQ.test',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe(GEMINI_BACKGROUND_ROUTE);
    expect(resolveTaskRoute('background_classify_extract', env, 'runtime')).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    });
  });
});

/**
 * VIL-556: the gateway client is built only for a clearance minted for the provider it
 * will call. No request is made here: `.messages.create` is never called, and the global
 * fetch is replaced so a regression cannot reach the network.
 */
describe('budgetedAiGateway requires a clearance for its provider', () => {
  let globalHosts: string[];
  beforeEach(() => {
    globalHosts = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        globalHosts.push(new URL(String(url)).host);
        return Response.json({});
      }),
    );
    vi.stubEnv('AI_GATEWAY_API_KEY', 'test-key-no-network');
    vi.stubEnv('VERCEL_KEY', '');
    vi.stubEnv('JEV_KEY', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('refuses to build a client for a forged clearance', () => {
    const forged = {
      basis: 'family_without_google',
      provider: 'deepseek',
    } as unknown as ProviderClearance;
    expect(() => budgetedAiGateway(CRON_SWEEP_CLIENT_OPTIONS, forged, 'deepseek')).toThrow(
      ProviderClearanceError,
    );
    expect(globalHosts).toEqual([]);
  });

  it('positive control: a minted clearance builds a client and sends nothing', async () => {
    const decision = await clearForProvider({ kind: 'parent_text' }, 'deepseek', 'client test');
    if (!('cleared' in decision)) throw new Error('expected a clearance for parent text');
    const gateway = budgetedAiGateway(
      CRON_SWEEP_CLIENT_OPTIONS,
      decision.cleared,
      'deepseek',
    ) as Anthropic;
    expect(gateway.timeout).toBe(CRON_SWEEP_CLIENT_OPTIONS.timeout);
    expect(globalHosts).toEqual([]);
  });

  it('refuses a Jev clearance offered to the DeepSeek gateway, before any key is required', async () => {
    const decision = await clearForProvider(
      { kind: 'google' },
      GOOGLE_CONTENT_PROVIDERS.jev,
      'client test',
    );
    if (!('cleared' in decision)) throw new Error('expected a Jev clearance');
    expect(() =>
      budgetedAiGateway(CRON_SWEEP_CLIENT_OPTIONS, decision.cleared, 'deepseek'),
    ).toThrow(ProviderClearanceError);
    expect(globalHosts).toEqual([]);
  });
});

describe('budgetedFirstPassEscalation', () => {
  let globalHosts: string[];
  beforeEach(() => {
    globalHosts = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        globalHosts.push(new URL(String(url)).host);
        return Response.json({});
      }),
    );
    vi.stubEnv('AI_GATEWAY_API_KEY', '');
    vi.stubEnv('VERCEL_KEY', '');
    vi.stubEnv('JEV_KEY', '');
    vi.stubEnv('FIRST_PASS_ESCALATION_ROUTE', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function minted(provider: string = GOOGLE_CONTENT_PROVIDERS.anthropic) {
    const decision = await clearForProvider({ kind: 'parent_text' }, provider, 'first pass test');
    if (!('cleared' in decision)) throw new Error('expected a clearance for parent text');
    return decision.cleared;
  }

  it('refuses a forged clearance before it reads a key', () => {
    const forged = { basis: 'parent_text', provider: 'anthropic' } as unknown as ProviderClearance;
    expect(() =>
      budgetedFirstPassEscalation(forged, GOOGLE_CONTENT_PROVIDERS.anthropic, {
        stage: 'kid_relevance',
      }),
    ).toThrow(ProviderClearanceError);
    expect(globalHosts).toEqual([]);
  });

  it('refuses a Jev clearance offered to Bedrock', async () => {
    const decision = await clearForProvider(
      { kind: 'google' },
      GOOGLE_CONTENT_PROVIDERS.jev,
      'first pass test',
    );
    if (!('cleared' in decision)) throw new Error('expected a Jev clearance');
    expect(() =>
      budgetedFirstPassEscalation(decision.cleared, GOOGLE_CONTENT_PROVIDERS.bedrock, {
        stage: 'kid_relevance',
      }),
    ).toThrow(ProviderClearanceError);
    expect(globalHosts).toEqual([]);
  });

  it('rejects a direct Anthropic route, a gateway Claude route, and Bedrock', () => {
    vi.stubEnv('FIRST_PASS_ESCALATION_ROUTE', 'anthropic:claude-haiku-5-5');
    expect(() => firstPassEscalationRoute()).toThrow(/must be gemini/);
    vi.stubEnv('FIRST_PASS_ESCALATION_ROUTE', 'gateway:anthropic/claude-haiku-5.5');
    expect(() => firstPassEscalationRoute()).toThrow(/must be gemini/);
    vi.stubEnv('FIRST_PASS_ESCALATION_ROUTE', 'bedrock:claude-haiku-4-5');
    expect(() => firstPassEscalationRoute()).toThrow(/must be gemini/);
  });

  it('names a missing Gemini key and sends nothing', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    const clearance = await minted(GOOGLE_CONTENT_PROVIDERS.gemini);
    expect(() =>
      budgetedFirstPassEscalation(clearance, GOOGLE_CONTENT_PROVIDERS.gemini, {
        stage: 'kid_relevance',
      }),
    ).toThrow(/not set/);
    expect(globalHosts).toEqual([]);
  });

  it('builds the default Gemini 4 hydrogen route and sends nothing', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'AQ.test');
    expect(firstPassEscalationRoute().spec).toBe('gemini:gemini-4-hydrogen');
    const client = budgetedFirstPassEscalation(
      await minted(GOOGLE_CONTENT_PROVIDERS.gemini),
      GOOGLE_CONTENT_PROVIDERS.gemini,
      { stage: 'kid_relevance' },
    ) as Anthropic;
    expect(client.timeout).toBe(FIRST_PASS_HAIKU_BUDGET.timeout);
    expect(client.maxRetries).toBe(0);
    expect(globalHosts).toEqual([]);
  });

  it('accepts a Gemini 4 neon escalation route', async () => {
    vi.stubEnv('FIRST_PASS_ESCALATION_ROUTE', 'gemini:gemini-4-neon');
    vi.stubEnv('GEMINI_API_KEY', 'AQ.test');
    expect(firstPassEscalationRoute()).toEqual({
      provider: 'gemini',
      model: 'gemini-4-neon',
      spec: 'gemini:gemini-4-neon',
    });
    const clearance = await minted(GOOGLE_CONTENT_PROVIDERS.gemini);
    expect(() =>
      budgetedFirstPassEscalation(clearance, GOOGLE_CONTENT_PROVIDERS.gemini, {
        stage: 'kid_relevance',
      }),
    ).not.toThrow();
    expect(globalHosts).toEqual([]);
  });

  it('rejects a retired Gemini flash id', () => {
    vi.stubEnv('FIRST_PASS_ESCALATION_ROUTE', 'gemini:gemini-3.8-flash');
    expect(() => firstPassEscalationRoute()).toThrow(/gemini-4-hydrogen or gemini-4-neon/);
  });
});
