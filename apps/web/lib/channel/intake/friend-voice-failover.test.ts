import Anthropic from '@anthropic-ai/sdk';
import { resetProviderCircuits } from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TURN_DEADLINE_MS } from '~/lib/channel/config';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import {
  FRIEND_ATTEMPT_TIMEOUT_MS,
  type FriendVoiceInput,
  createFriendVoiceComposer,
  speakFriend,
} from './friend-voice';
import { intakeTriageEnv } from './intake-triage-route';

/**
 * Gemini 400 then a slow Bedrock write. The 12s/8s attempt budgets stay.
 * The primary leg is the one they bound. The fallback keeps the turn.
 */

const GEMINI_DELAY_MS = 2_000;
const BEDROCK_DELAY_MS = 11_000;

beforeEach(() => {
  resetProviderCircuits();
  vi.stubEnv('HALE_LLM_NO_STREAM', '1');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', undefined);
  vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
  vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
  vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function blank(over: Partial<FriendVoiceInput> & Pick<FriendVoiceInput, 'step'>): FriendVoiceInput {
  return {
    language: 'en',
    address: 'tu',
    introduce: false,
    parentWords: 'hi',
    recentTurns: [],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...over,
  };
}

function triageEnv(): Record<string, string | undefined> {
  return intakeTriageEnv({
    GEMINI_API_KEY: 'AQ.test',
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-hydrogen',
    BEDROCK_AWS_REGION: 'us-east-1',
    BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
    BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
    MODEL_CIRCUIT_FAILURES: '1000000',
  });
}

function hrefOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const abort = () => {
      clearTimeout(timer);
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

function replyMessage(text: string) {
  return {
    id: 'msg_onboarding',
    type: 'message',
    role: 'assistant',
    model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    stop_reason: 'tool_use',
    stop_sequence: null,
    content: [
      {
        type: 'tool_use',
        id: 'toolu_reply',
        name: 'reply',
        input: {
          reply: text,
          asks: true,
          parentQuestion: false,
          connectorsOffered: [],
          joinPointer: null,
          claimsSaved: false,
          signupAsk: false,
          deniesCapability: false,
        },
      },
    ],
    usage: { input_tokens: 12, output_tokens: 20 },
  };
}

function replyFor(body: string): string {
  return body.includes('swim lessons') ? 'What do they like to do?' : 'How old are your kids?';
}

describe('onboarding failover still sends', () => {
  it('keeps the attempt budgets where they were', () => {
    expect(FRIEND_ATTEMPT_TIMEOUT_MS).toBe(12_000);
    expect(TURN_DEADLINE_MS).toBe(90_000);
  });

  it('sends the ages and activities replies when Gemini returns 400 and Bedrock answers after 11s', async () => {
    const urls: string[] = [];
    let geminiSignal: AbortSignal | undefined;
    let bedrockSignal: AbortSignal | undefined;
    const fetch = (async (
      input: string | URL | Request,
      init?: { signal?: AbortSignal; body?: unknown },
    ) => {
      const href = hrefOf(input);
      urls.push(href);
      if (href.includes('generativelanguage.googleapis.com')) {
        geminiSignal = init?.signal;
        await wait(GEMINI_DELAY_MS, init?.signal);
        return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      bedrockSignal = init?.signal;
      await wait(BEDROCK_DELAY_MS, init?.signal);
      const body = typeof init?.body === 'string' ? init.body : '';
      return new Response(JSON.stringify(replyMessage(replyFor(body))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
    const client = budgetedAnthropic(
      { ...HOT_SMS_CLIENT_OPTIONS, fetch },
      { stage: 'triage', env: triageEnv() },
    );
    const composer = createFriendVoiceComposer(client);
    const pages: string[] = [];
    const started = Date.now();
    const ages = await speakFriend(composer, blank({ step: 'ages', parentWords: 'Toronto, 3' }), {
      page: async (text) => pages.push(text),
    });
    const activities = await speakFriend(
      composer,
      blank({ step: 'activities', parentWords: 'swim lessons' }),
      { page: async (text) => pages.push(text) },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(TURN_DEADLINE_MS);
    expect(ages.bubbles.length).toBeGreaterThan(0);
    expect(ages.body).toBe('How old are your kids?');
    expect(ages.source).not.toBe('unsent');
    expect(activities.bubbles.length).toBeGreaterThan(0);
    expect(activities.body).toBe('What do they like to do?');
    expect(activities.body.toLowerCase()).not.toContain('swim');
    expect(activities.source).not.toBe('unsent');
    expect(pages).toEqual([]);
    expect(geminiSignal?.aborted).toBe(true);
    expect(bedrockSignal?.aborted).toBe(false);
    expect(urls.some((url) => url.includes('bedrock'))).toBe(true);
    expect(urls.some((url) => url.includes('api.anthropic.com'))).toBe(false);
    expect(urls.some((url) => url.includes('gemini-3.8-flash'))).toBe(false);
  }, 60_000);

  it('a fallback abort still sends a fast-lane reply', async () => {
    const bedrockUrls: string[] = [];
    const fastBodies: string[] = [];
    const fetch = (async (input: string | URL | Request, init?: { body?: unknown }) => {
      const href = hrefOf(input);
      if (href.includes('generativelanguage.googleapis.com')) {
        return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      bedrockUrls.push(href);
      const body = typeof init?.body === 'string' ? init.body : '';
      if (!href.includes('claude-haiku-4-5')) throw new Anthropic.APIUserAbortError();
      fastBodies.push(body);
      return new Response(JSON.stringify(replyMessage('How old are your kids?')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
    const client = budgetedAnthropic(
      { ...HOT_SMS_CLIENT_OPTIONS, fetch },
      { stage: 'triage', env: triageEnv() },
    );
    const pages: string[] = [];
    const started = Date.now();
    const spoken = await speakFriend(
      createFriendVoiceComposer(client),
      blank({ step: 'ages', parentWords: 'Toronto, 3' }),
      { page: async (text) => pages.push(text) },
    );
    expect(Date.now() - started).toBeLessThan(TURN_DEADLINE_MS);
    expect(spoken.bubbles.length).toBeGreaterThan(0);
    expect(spoken.body).toBe('How old are your kids?');
    expect(spoken.source).not.toBe('unsent');
    expect(pages).toEqual([]);
    expect(bedrockUrls.some((url) => url.includes('claude-haiku-4-5'))).toBe(true);
    expect(bedrockUrls.at(-1)).toContain('claude-haiku-4-5');
    expect(bedrockUrls.at(-1)).not.toContain('claude-opus-4-6');
    expect(fastBodies.at(-1)).toMatch(/"max_tokens":\s*800/);
  }, 20_000);

  it('pages when no provider can write, and sends nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = (async (input: string | URL | Request) => {
      const href = hrefOf(input);
      const status = href.includes('generativelanguage.googleapis.com') ? 400 : 500;
      return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
    const client = budgetedAnthropic(
      { ...HOT_SMS_CLIENT_OPTIONS, fetch },
      { stage: 'triage', env: triageEnv() },
    );
    const pages: string[] = [];
    const spoken = await speakFriend(
      createFriendVoiceComposer(client),
      blank({ step: 'ages', parentWords: 'Toronto, 3' }),
      { page: async (text) => pages.push(text) },
    );
    expect(spoken).toMatchObject({ source: 'unsent', body: '', bubbles: [] });
    expect(pages).toEqual(['onboarding friend voice unsent step=ages reason=model_failed']);
    expect(error.mock.calls).toContainEqual([
      expect.objectContaining({ step: 'ages', fallback: 'model_failed' }),
      'onboarding-friend: no provider could write the reply',
    ]);
    error.mockRestore();
  });
});
