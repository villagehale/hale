import type { AgentClient } from '@hale/agent';
import {
  BEDROCK_FAILOVER_TIMEOUT_MS,
  createRoutedClient,
  resetProviderCircuits,
} from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAST_ATTEMPT_TIMEOUT_MS,
  FRIEND_ATTEMPT_TIMEOUT_MS,
  FriendAttemptTimeout,
  type FriendVoiceComposer,
  type FriendVoiceInput,
  createFriendVoiceComposer,
  friendComposeOuterMs,
  speakFriend,
} from './friend-voice';

/**
 * Gemini hangs for the lane budget, then hangs the timeout retry too. Bedrock
 * answers about 11s after failover starts. The lane timer must not abort that
 * Bedrock call: Bedrock keeps its own 25s after Gemini fails.
 */

const BEDROCK_DELAY_MS = 11_000;

const KEYS = {
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
  MODEL_CIRCUIT_FAILURES: '20',
};

function blank(over: Partial<FriendVoiceInput> & Pick<FriendVoiceInput, 'step'>): FriendVoiceInput {
  return {
    language: 'en',
    address: 'tu',
    introduce: false,
    parentWords: 'Maya is 4',
    recentTurns: [],
    placeLabel: 'M5V',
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

function toolMessage(reply: string) {
  return {
    id: 'msg_bedrock',
    type: 'message',
    role: 'assistant',
    model: 'us.anthropic.claude-opus-4-6-v1',
    content: [{ type: 'tool_use', id: 'toolu_bedrock', name: 'reply', input: { reply } }],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 8 },
  };
}

function replyFor(body: string): string {
  // The user brief is a JSON string inside the request body, so its quotes are escaped.
  const step = /\\"step\\":\\"([a-z_]+)\\"/.exec(body)?.[1];
  if (step === 'kids_names') return 'Kingston, got it. Who are the kids?';
  if (step === 'ages') return 'How old are your kids?';
  throw new Error(`unrecognized step in model request: ${step ?? 'none'}`);
}

async function readBody(init?: RequestInit): Promise<string> {
  const body = init?.body;
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return '';
}

function hrefOf(url: string | URL | Request): string {
  if (typeof url === 'string') return url;
  if (url instanceof URL) return url.href;
  return url.url;
}

function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => {
      const reason = signal?.reason;
      reject(
        reason instanceof Error
          ? reason
          : new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    if (!signal) {
      reject(new Error('gemini fetch had no signal'));
      return;
    }
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

function waitBedrock(signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, BEDROCK_DELAY_MS);
    const fail = () => {
      clearTimeout(timer);
      const reason = signal?.reason;
      reject(
        reason instanceof Error
          ? reason
          : new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    if (signal?.aborted) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}

function routed(failBedrock: boolean) {
  const calls = { gemini: 0, bedrock: 0 };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = hrefOf(url);
    if (href.includes('generativelanguage.googleapis.com')) {
      calls.gemini += 1;
      return hang(init?.signal ?? null);
    }
    if (href.includes('bedrock')) {
      calls.bedrock += 1;
      if (failBedrock) {
        return new Response(JSON.stringify({ message: 'down' }), { status: 500 });
      }
      const body = await readBody(init);
      await waitBedrock(init?.signal ?? null);
      return new Response(JSON.stringify(toolMessage(replyFor(body))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected host ${href}`);
  }) as typeof fetch;
  const client = createRoutedClient({
    taskClass: 'parent_reply',
    timeout: 30_000,
    maxRetries: 1,
    fetch: fetchImpl,
    log: () => undefined,
    env: KEYS,
  });
  return { client: client as AgentClient, calls };
}

beforeEach(() => {
  resetProviderCircuits();
  vi.stubEnv('HALE_LLM_NO_STREAM', '1');
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
  vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('onboarding failover', () => {
  it('sends the Bedrock reply after Gemini hangs, and pages only when both fail', async () => {
    const ages = routed(false);
    const kids = routed(false);
    const recovery = routed(false);
    const fast = routed(false);
    const both = routed(true);
    const realFast = createFriendVoiceComposer(fast.client);
    const fastComposer: FriendVoiceComposer = {
      async compose(input, options) {
        if (!options?.fast) throw new FriendAttemptTimeout();
        return realFast.compose(input, options);
      },
    };

    const speak = async (composer: FriendVoiceComposer, input: FriendVoiceInput) => {
      const pages: string[] = [];
      const started = Date.now();
      const spoken = await speakFriend(composer, input, {
        page: async (text) => {
          pages.push(text);
        },
      });
      return { spoken, elapsed: Date.now() - started, pages };
    };

    const recoveryInput = blank({
      step: 'ages',
      introduce: true,
      lastInbound: { minutesAgo: 12, overnight: false, yesterday: false },
    });

    const [agesResult, kidsResult, recoveryResult, fastResult, bothResult] = await Promise.all([
      speak(createFriendVoiceComposer(ages.client), blank({ step: 'ages' })),
      speak(
        createFriendVoiceComposer(kids.client),
        blank({ step: 'kids_names', parentWords: 'K7L 1A1', placeLabel: 'Kingston' }),
      ),
      speak(createFriendVoiceComposer(recovery.client), recoveryInput),
      speak(fastComposer, blank({ step: 'ages' })),
      speak(createFriendVoiceComposer(both.client), blank({ step: 'ages' })),
    ]);

    for (const result of [agesResult, recoveryResult, fastResult]) {
      expect(result.spoken.body).toBe('How old are your kids?');
      expect(result.spoken.source).not.toBe('unsent');
      expect(result.pages).toEqual([]);
      expect(result.elapsed).toBeGreaterThanOrEqual(
        FAST_ATTEMPT_TIMEOUT_MS + FAST_ATTEMPT_TIMEOUT_MS + BEDROCK_DELAY_MS - 1_500,
      );
      expect(result.elapsed).toBeLessThan(
        FRIEND_ATTEMPT_TIMEOUT_MS +
          FRIEND_ATTEMPT_TIMEOUT_MS +
          BEDROCK_FAILOVER_TIMEOUT_MS +
          15_000,
      );
    }
    expect(kidsResult.spoken.body).toBe('Kingston, got it. Who are the kids?');
    expect(kidsResult.spoken.source).not.toBe('unsent');
    expect(kidsResult.pages).toEqual([]);
    expect(kidsResult.elapsed).toBeGreaterThanOrEqual(
      FRIEND_ATTEMPT_TIMEOUT_MS + FRIEND_ATTEMPT_TIMEOUT_MS + BEDROCK_DELAY_MS - 1_500,
    );
    for (const calls of [ages.calls, kids.calls, recovery.calls, fast.calls]) {
      expect(calls.gemini).toBeGreaterThan(0);
      expect(calls.bedrock).toBeGreaterThan(0);
    }

    expect(bothResult.spoken).toMatchObject({ source: 'unsent', body: '' });
    expect(bothResult.pages.some((text) => text.includes('model_failed'))).toBe(true);
    // Full compose and the fast pass each hang through the first Gemini window
    // and the timeout retry, then Bedrock fails immediately.
    expect(both.calls.gemini).toBeGreaterThanOrEqual(4);
    expect(both.calls.bedrock).toBeGreaterThan(0);
    expect(bothResult.elapsed).toBeGreaterThanOrEqual(
      FRIEND_ATTEMPT_TIMEOUT_MS +
        FRIEND_ATTEMPT_TIMEOUT_MS +
        FAST_ATTEMPT_TIMEOUT_MS +
        FAST_ATTEMPT_TIMEOUT_MS -
        1_500,
    );
    expect(bothResult.elapsed).toBeLessThan(
      FRIEND_ATTEMPT_TIMEOUT_MS +
        FRIEND_ATTEMPT_TIMEOUT_MS +
        FAST_ATTEMPT_TIMEOUT_MS +
        FAST_ATTEMPT_TIMEOUT_MS +
        BEDROCK_FAILOVER_TIMEOUT_MS +
        15_000,
    );
  }, 180_000);
});

describe('onboarding Gemini timeout retry', () => {
  it('keeps the ages reply on Gemini when the timeout retry writes', async () => {
    const calls = { gemini: 0, bedrock: 0 };
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = hrefOf(url);
      if (href.includes('generativelanguage.googleapis.com')) {
        calls.gemini += 1;
        if (calls.gemini === 1) return hang(init?.signal ?? null);
        const body = await readBody(init);
        const reply = replyFor(body);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'reply', args: { reply } } }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href.includes('bedrock')) {
        calls.bedrock += 1;
        throw new Error('Bedrock should not run when the Gemini retry writes');
      }
      throw new Error(`unexpected host ${href}`);
    }) as typeof fetch;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 1,
      fetch: fetchImpl,
      log: () => undefined,
      env: KEYS,
    });
    const pages: string[] = [];
    const spoken = await speakFriend(
      createFriendVoiceComposer(client as AgentClient),
      blank({ step: 'ages' }),
      {
        page: async (text) => {
          pages.push(text);
        },
      },
    );
    expect(spoken.body).toBe('How old are your kids?');
    expect(spoken.source).not.toBe('unsent');
    expect(pages).toEqual([]);
    expect(calls.gemini).toBe(2);
    expect(calls.bedrock).toBe(0);
  }, 60_000);
});

describe('onboarding lane budgets', () => {
  it('gives the full try and the fast pass 30s, above the old 8s Gemini cap', () => {
    expect(FRIEND_ATTEMPT_TIMEOUT_MS).toBe(30_000);
    expect(FAST_ATTEMPT_TIMEOUT_MS).toBe(30_000);
    expect(FRIEND_ATTEMPT_TIMEOUT_MS).toBeGreaterThan(8_000);
    expect(FAST_ATTEMPT_TIMEOUT_MS).toBeGreaterThan(8_000);
    expect(BEDROCK_FAILOVER_TIMEOUT_MS).toBe(25_000);
  });

  it('leaves room for one Gemini timeout retry and the Bedrock window', () => {
    expect(friendComposeOuterMs(FRIEND_ATTEMPT_TIMEOUT_MS)).toBe(
      FRIEND_ATTEMPT_TIMEOUT_MS + FRIEND_ATTEMPT_TIMEOUT_MS + BEDROCK_FAILOVER_TIMEOUT_MS,
    );
    expect(friendComposeOuterMs(FAST_ATTEMPT_TIMEOUT_MS)).toBe(
      FAST_ATTEMPT_TIMEOUT_MS + FAST_ATTEMPT_TIMEOUT_MS + BEDROCK_FAILOVER_TIMEOUT_MS,
    );
  });
});
