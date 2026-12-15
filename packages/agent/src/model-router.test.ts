import Anthropic from '@anthropic-ai/sdk';
import { EventStreamCodec } from '@smithy/eventstream-codec';
import { fromUtf8, toUtf8 } from '@smithy/util-utf8';
import { beforeEach, describe, expect, it } from 'vitest';
import { BEDROCK_FAILOVER_MODEL, createClaudeClient } from './claude-provider.mjs';
import { DEFAULT_GEMINI_MODEL } from './gemini-grader.mjs';
import {
  TASK_CLASSES,
  createRoutedClient,
  crossProviderPeer,
  isFailoverError,
  resetProviderCircuits,
  resolveTaskFallback,
  resolveTaskRoute,
  triageEscalation,
  withProviderFailover,
} from './model-router.mjs';
import { PARENT_TEXT_FAILOVER_MODEL, PARENT_TEXT_MODEL, pickLane } from './model.js';

beforeEach(() => {
  resetProviderCircuits();
});

const MESSAGE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function fail(status: number, type: string, message = 'nope', name = 'APIError') {
  const error = new Error(message);
  error.name = name;
  return Object.assign(error, { status, error: { error: { type, message } } });
}

const TEXT = {
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'text_delta', text: 'ok' },
};

function streamOf(events: unknown[], final: unknown) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
    finalMessage: async () => final,
    on() {
      return this;
    },
  };
}

function streamThatRejects(error: Error, events: unknown[] = []) {
  let armed = false;
  const stream = {
    on(event: string) {
      if (event === 'error') armed = true;
      return stream;
    },
    finalMessage() {
      armed = true;
      return Promise.reject(error);
    },
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
      throw error;
    },
  };
  queueMicrotask(() => {
    if (!armed) Promise.reject(error);
  });
  return stream;
}

async function quiet<T>(run: () => Promise<T>) {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const value = await run();
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
    return value;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

const ALLOWED_GEMINI_MODELS = new Set(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon']);

const DEFAULT_MODELS: Record<(typeof TASK_CLASSES)[number], string> = {
  parent_reply: 'gemini-4-hydrogen',
  hard_reasoning_rules: 'gemini-4-hydrogen',
  background_classify_extract: 'gemini-4-hydrogen',
  vision_photos_flyers: 'gemini-4-hydrogen',
  triage_relevance: 'gemini-4-hydrogen',
  eval_grader: DEFAULT_GEMINI_MODEL,
  browser_signup_agent: 'gemini-4-hydrogen',
  find_search: 'gemini-4-hydrogen',
};

describe('task routes default to Gemini', () => {
  it('leaves every class on Gemini, in every scope, with no configured fallback', () => {
    for (const taskClass of TASK_CLASSES) {
      for (const scope of ['runtime', 'eval'] as const) {
        expect(resolveTaskRoute(taskClass, {}, scope)).toEqual({
          provider: 'gemini',
          model: DEFAULT_MODELS[taskClass],
          source: 'default',
        });
      }
      expect(resolveTaskFallback(taskClass, {})).toBeNull();
    }
  });

  it('keeps every resolved class default on an allowed Gemini model', () => {
    for (const taskClass of TASK_CLASSES) {
      for (const scope of ['runtime', 'eval'] as const) {
        const route = resolveTaskRoute(taskClass, {}, scope);
        expect(route.provider).toBe('gemini');
        expect(ALLOWED_GEMINI_MODELS.has(route.model ?? '')).toBe(true);
        const peer = crossProviderPeer(route, null, taskClass, {});
        expect(peer?.provider).toBe('bedrock');
        expect(peer?.model ?? '').not.toMatch(/gemini-/);
      }
      const fromBedrock = crossProviderPeer(
        { provider: 'bedrock', model: 'claude-haiku-4-5' },
        null,
        taskClass,
        {},
      );
      expect(fromBedrock?.provider).toBe('gemini');
      expect(ALLOWED_GEMINI_MODELS.has(fromBedrock?.model ?? '')).toBe(true);
    }
  });

  it('rejects a retired model id on every class default, fallback, and parent-text lane', () => {
    const retired =
      /gemini-[0-3]\b|gemini-[0-3]\.|flash-lite|-latest|claude-haiku-5-5|claude-sonnet-5-5|claude-opus-5-5/;
    for (const taskClass of TASK_CLASSES) {
      for (const scope of ['runtime', 'eval'] as const) {
        const route = resolveTaskRoute(taskClass, {}, scope);
        expect(route.model ?? '').not.toMatch(retired);
        const peer = crossProviderPeer(route, null, taskClass, {});
        expect(peer?.model ?? '').not.toMatch(retired);
      }
      expect(resolveTaskFallback(taskClass, {})?.model ?? '').not.toMatch(retired);
      expect(triageEscalation(0, {}).route?.model ?? '').not.toMatch(retired);
    }
    expect(BEDROCK_FAILOVER_MODEL).not.toMatch(retired);
    expect(pickLane('speak').model).toBe(PARENT_TEXT_MODEL);
    expect(pickLane('screen').model).toBe(PARENT_TEXT_MODEL);
    expect(pickLane('speak').model).not.toMatch(retired);
    expect(pickLane('screen').model).not.toMatch(retired);
    expect(PARENT_TEXT_FAILOVER_MODEL).toBe('claude-haiku-4-5');
    expect(PARENT_TEXT_FAILOVER_MODEL).not.toMatch(retired);
    expect(
      resolveTaskFallback('parent_reply', {
        MODEL_FALLBACK_PARENT_REPLY: `bedrock:${PARENT_TEXT_FAILOVER_MODEL}`,
      }),
    ).toEqual({ provider: 'bedrock', model: PARENT_TEXT_FAILOVER_MODEL });
  });

  it('lets a per-class env beat the JSON table, and keeps the model id case', () => {
    const env = {
      MODEL_ROUTES: JSON.stringify({
        parent_reply: { route: 'bedrock:claude-sonnet-4-6', fallback: 'gemini:gemini-4-carbon' },
      }),
      MODEL_ROUTE_PARENT_REPLY: 'gemini:Gemini-Custom',
    };
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'gemini',
      model: 'Gemini-Custom',
      source: 'MODEL_ROUTE_PARENT_REPLY',
    });
    expect(resolveTaskFallback('parent_reply', env)).toEqual({
      provider: 'gemini',
      model: 'gemini-4-carbon',
    });
  });

  it('reads the grader provider without pinning a model', () => {
    expect(
      resolveTaskRoute('eval_grader', { EVAL_GRADER_PROVIDER: 'gemini' }, 'eval'),
    ).toMatchObject({ provider: 'gemini', model: null, source: 'EVAL_GRADER_PROVIDER' });
    expect(resolveTaskRoute('parent_reply', { EVAL_GRADER_PROVIDER: 'gemini' }, 'runtime')).toEqual(
      {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        source: 'default',
      },
    );
  });

  it('uses that Gemini default in production, preview, and when no key is visible', () => {
    for (const env of [
      { VERCEL_ENV: 'production' },
      { VERCEL_ENV: 'preview' },
      { VERCEL_ENV: 'development' },
      {},
      { GEMINI_API_KEY: 'AQ.test', VERCEL_ENV: 'production' },
      { GEMINI_API_KEY: 'AQ.test', VERCEL_ENV: 'preview' },
    ]) {
      expect(resolveTaskRoute('parent_reply', env, 'runtime')).toEqual({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        source: 'default',
      });
      expect(resolveTaskRoute('parent_reply', env, 'eval').provider).toBe('gemini');
    }
    expect(resolveTaskRoute('eval_grader', { VERCEL_ENV: 'preview' }, 'eval')).toMatchObject({
      provider: 'gemini',
      model: DEFAULT_GEMINI_MODEL,
      source: 'default',
    });
    expect(resolveTaskRoute('browser_signup_agent', { VERCEL_ENV: 'production' })).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    });
  });

  it('throws bad_config when a MODEL_ROUTE_* is empty or whitespace, and does not fall back', () => {
    for (const value of ['', ' ', '\n', '\t  ']) {
      expect(() => resolveTaskRoute('parent_reply', { MODEL_ROUTE_PARENT_REPLY: value })).toThrow(
        /is empty/,
      );
      try {
        resolveTaskRoute('background_classify_extract', {
          MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: value,
        });
        throw new Error('empty route was accepted');
      } catch (err) {
        expect((err as { code?: string }).code).toBe('bad_config');
      }
      expect(() =>
        createRoutedClient({
          taskClass: 'parent_reply',
          env: { MODEL_ROUTE_PARENT_REPLY: value, GEMINI_API_KEY: 'AQ.test' },
        }),
      ).toThrow(/is empty/);
    }
  });

  it('never defaults a class to direct Anthropic', () => {
    for (const taskClass of TASK_CLASSES) {
      const route = resolveTaskRoute(taskClass, {});
      expect(route.provider).toBe('gemini');
      expect(route.model).toBe(DEFAULT_MODELS[taskClass]);
      expect(route).not.toMatchObject({ provider: 'anthropic', model: null });
    }
    expect(() => createClaudeClient({})).toThrow(/direct Anthropic/);
    expect(() => resolveTaskRoute('parent_reply', { LLM_PROVIDER: 'anthropic' })).toThrow(
      /direct Anthropic/,
    );
  });

  it('does not read the retired route vars', () => {
    expect(
      resolveTaskRoute('vision_photos_flyers', {
        MODEL_ROUTE_VISION_PHOTOS_FLYERS: 'bedrock:claude-sonnet-5-5',
      }),
    ).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: 'default',
    });
    expect(
      resolveTaskRoute('triage_relevance', {
        MODEL_ROUTE_TRIAGE_RELEVANCE: 'bedrock:claude-haiku-5-5',
      }),
    ).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: 'default',
    });
    expect(
      resolveTaskRoute('hard_reasoning_rules', {
        MODEL_ROUTE_HARD_REASONING_RULES: 'bedrock:claude-opus-5-5',
      }),
    ).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: 'default',
    });
  });

  it('rejects direct Anthropic and a Claude model on the gateway', () => {
    expect(() =>
      resolveTaskRoute('parent_reply', { MODEL_ROUTE_PARENT_REPLY: 'anthropic:claude-sonnet-5-5' }),
    ).toThrow(/direct Anthropic/);
    expect(() =>
      resolveTaskRoute('parent_reply', {
        MODEL_ROUTE_PARENT_REPLY: 'gateway:anthropic/claude-sonnet-5.5',
      }),
    ).toThrow(/AI Gateway/);
    expect(() =>
      resolveTaskFallback('parent_reply', {
        MODEL_FALLBACK_PARENT_REPLY: 'anthropic:claude-haiku-5-5',
      }),
    ).toThrow(/direct Anthropic/);
  });

  it('keeps an explicit route or LLM_PROVIDER over the Gemini default', () => {
    const env = { GEMINI_API_KEY: 'AQ.test', VERCEL_ENV: 'production' };
    expect(
      resolveTaskRoute('parent_reply', {
        ...env,
        MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-4-6',
      }),
    ).toMatchObject({
      provider: 'bedrock',
      model: 'claude-sonnet-4-6',
      source: 'MODEL_ROUTE_PARENT_REPLY',
    });
    expect(resolveTaskRoute('parent_reply', { ...env, LLM_PROVIDER: 'bedrock' })).toMatchObject({
      provider: 'bedrock',
      source: 'LLM_PROVIDER',
    });
  });

  it('rejects a Claude 5.5 Bedrock route, profile, and fallback', () => {
    expect(() =>
      resolveTaskRoute('parent_reply', { MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-5-5' }),
    ).toThrow(/Claude 5.5/);
    expect(() =>
      resolveTaskRoute('parent_reply', {
        MODEL_ROUTE_PARENT_REPLY: 'bedrock:us.anthropic.claude-haiku-5-5',
      }),
    ).toThrow(/Claude 5.5/);
    expect(() =>
      resolveTaskFallback('background_classify_extract', {
        MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-opus-4-5',
      }),
    ).toThrow(/cannot serve claude-opus-4-5/);
    expect(() =>
      resolveTaskRoute('hard_reasoning_rules', {
        MODEL_ROUTES: JSON.stringify({
          hard_reasoning_rules: { route: 'bedrock:claude-opus-5-5' },
        }),
      }),
    ).toThrow(/Claude 5.5/);
  });

  it('rejects an empty model id', () => {
    expect(() =>
      resolveTaskRoute('parent_reply', { MODEL_ROUTE_PARENT_REPLY: 'bedrock:' }),
    ).toThrow(/missing a model id/);
  });
});

describe('triage_relevance stays unwired', () => {
  it('does not escalate when nothing is configured', () => {
    expect(triageEscalation(0.1, {})).toEqual({ escalate: false, reason: 'unset' });
  });

  it('escalates only under the threshold, and only when a second route is set', () => {
    const env = {
      MODEL_ESCALATE_TRIAGE_RELEVANCE: 'bedrock:claude-haiku-4-5',
      TRIAGE_RELEVANCE_MIN_CONFIDENCE: '0.7',
    };
    expect(triageEscalation(0.69, env)).toMatchObject({
      escalate: true,
      reason: 'below_threshold',
      route: { provider: 'bedrock', model: 'claude-haiku-4-5' },
    });
    expect(triageEscalation(0.7, env).escalate).toBe(false);
    expect(triageEscalation(0.1, { TRIAGE_RELEVANCE_MIN_CONFIDENCE: '0.7' })).toEqual({
      escalate: false,
      reason: 'no_escalate_route',
    });
  });

  it('reads the threshold from the JSON slot', () => {
    const env = {
      MODEL_ROUTES: JSON.stringify({
        triage_relevance: {
          route: 'gemini:gemini-4-hydrogen',
          escalate: 'bedrock:claude-haiku-4-5',
          minConfidence: 0.4,
        },
      }),
    };
    expect(triageEscalation(0.2, env).escalate).toBe(true);
    expect(triageEscalation(0.4, env).escalate).toBe(false);
  });
});

describe('failover', () => {
  it('names billing, 400, 403, 429, 5xx, timeouts, and credit or quota, and leaves a 401 or a caller abort alone', () => {
    expect(isFailoverError(fail(402, 'billing_error'))).toBe(true);
    expect(isFailoverError(fail(403, 'permission_error'))).toBe(true);
    expect(isFailoverError(fail(429, 'rate_limit_error'))).toBe(true);
    expect(isFailoverError(fail(500, 'api_error'))).toBe(true);
    expect(isFailoverError(fail(503, 'api_error'))).toBe(true);
    expect(isFailoverError(fail(529, 'overloaded_error'))).toBe(true);
    expect(isFailoverError(fail(400, 'invalid_request_error', 'schema'))).toBe(true);
    expect(
      isFailoverError(fail(400, 'invalid_request_error', 'Your credit balance is too low')),
    ).toBe(true);
    expect(isFailoverError(Object.assign(new Error('quota exceeded'), {}))).toBe(true);
    expect(isFailoverError(fail(401, 'authentication_error'))).toBe(false);
    expect(
      isFailoverError(Object.assign(new Error('missing key'), { name: 'LlmProviderError' })),
    ).toBe(false);
    expect(
      isFailoverError(Object.assign(new Error('timed out'), { name: 'APIConnectionTimeoutError' })),
    ).toBe(true);
    expect(isFailoverError(Object.assign(new Error('stop'), { name: 'APIUserAbortError' }))).toBe(
      false,
    );
    expect(isFailoverError(new Anthropic.APIConnectionTimeoutError())).toBe(true);
    expect(isFailoverError(new Anthropic.APIUserAbortError())).toBe(false);
  });

  it('fails over a production-minified timeout whose class name is gone', () => {
    // A production bundle renames the SDK class (constructor.name "i") and the
    // SDK leaves .name as "Error". instanceof still matches. The name check does not.
    const timeout = new Anthropic.APIConnectionTimeoutError();
    Object.defineProperty(timeout, 'name', { value: 'Error' });
    Object.defineProperty(timeout, 'constructor', {
      configurable: true,
      value: class i extends Error {},
    });
    expect(timeout instanceof Anthropic.APIConnectionTimeoutError).toBe(true);
    expect(timeout.constructor.name).toBe('i');
    expect(isFailoverError(timeout)).toBe(true);

    const connection = new Anthropic.APIConnectionError({ message: 'socket' });
    Object.defineProperty(connection, 'name', { value: 'Error' });
    Object.defineProperty(connection, 'constructor', {
      configurable: true,
      value: class i extends Error {},
    });
    expect(isFailoverError(connection)).toBe(true);

    const abort = new Anthropic.APIUserAbortError();
    Object.defineProperty(abort, 'name', { value: 'Error' });
    Object.defineProperty(abort, 'constructor', {
      configurable: true,
      value: class i extends Error {},
    });
    expect(isFailoverError(abort)).toBe(false);
  });

  it('retries the same turn on the fallback and logs the class and provider', async () => {
    const logs: string[] = [];
    let fallbackCalls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw fail(429, 'rate_limit_error');
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: (line: string) => logs.push(line),
        buildFallback: () => ({
          messages: {
            create: async (params: unknown) => {
              fallbackCalls += 1;
              const model = (params as { model?: string }).model;
              return { text: 'from-fallback', model };
            },
          },
        }),
      },
    );
    await expect(
      wrapped.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 8, messages: [] }),
    ).resolves.toEqual({ text: 'from-fallback', model: 'claude-haiku-5-5' });
    expect(fallbackCalls).toBe(1);
    expect(logs[0]).toContain('"class":"parent_reply"');
    expect(logs[0]).toContain('"provider":"anthropic"');
    expect(logs[0]).toContain('"fallback":"bedrock"');
  });

  it('does not send a server-side tool to a fallback that cannot run it', async () => {
    const original = fail(402, 'billing_error');
    let built = false;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw original;
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: null },
        log: () => {},
        buildFallback: () => {
          built = true;
          return { messages: { create: async () => ({ ok: true }) } };
        },
      },
    );
    await expect(
      wrapped.messages.create({
        model: 'claude-haiku-5-5',
        tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      }),
    ).rejects.toBe(original);
    expect(built).toBe(false);
  });

  it('lets the fallback error propagate', async () => {
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw fail(500, 'api_error');
          },
        },
      },
      {
        taskClass: 'eval_grader',
        from: 'anthropic',
        fallback: { provider: 'anthropic', model: null },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              throw fail(500, 'api_error', 'still down');
            },
          },
        }),
      },
    );
    await expect(wrapped.messages.create({ model: 'claude-haiku-5-5' })).rejects.toThrow(
      /still down/,
    );
  });

  it('retries create when the primary returns 403', async () => {
    let fallbackCalls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw fail(403, 'permission_error');
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              fallbackCalls += 1;
              return { text: 'from-fallback' };
            },
          },
        }),
      },
    );
    await expect(wrapped.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'from-fallback',
    });
    expect(fallbackCalls).toBe(1);
  });

  it('streams from the primary when the primary works', async () => {
    let fallbackCalls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw new Error('not used');
          },
          stream: () => streamOf([TEXT], { text: 'ok', model: 'primary' }),
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => {
          fallbackCalls += 1;
          return {
            messages: {
              create: async () => {
                throw new Error('not used');
              },
              stream: () => streamOf([], { text: 'fallback' }),
            },
          };
        },
      },
    );
    const text: string[] = [];
    const stream = wrapped.messages.stream({ model: 'claude-sonnet-5-5' });
    expect(typeof stream.finalMessage).toBe('function');
    stream.on('text', (part) => text.push(String(part)));
    const events: unknown[] = [];
    for await (const event of stream) events.push(event);
    await expect(stream.finalMessage()).resolves.toEqual({ text: 'ok', model: 'primary' });
    expect(events).toEqual([TEXT]);
    expect(text).toEqual(['ok']);
    expect(fallbackCalls).toBe(0);
  });

  it('streams the fallback when the primary returns 403 and does not reject unhandled', async () => {
    const denied = fail(403, 'permission_error');
    let fallbackCalls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw new Error('not used');
          },
          stream: () => streamThatRejects(denied),
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              throw new Error('not used');
            },
            stream: () => {
              fallbackCalls += 1;
              return streamOf([TEXT], { text: 'from-fallback' });
            },
          },
        }),
      },
    );
    const stream = wrapped.messages.stream({ model: 'claude-sonnet-5-5' });
    expect(stream.finalMessage).toEqual(expect.any(Function));
    await quiet(async () => {
      await expect(stream.finalMessage()).resolves.toEqual({ text: 'from-fallback' });
    });
    expect(fallbackCalls).toBe(1);
  });

  it('does not send the fallback after the primary stream has started', async () => {
    const died = fail(500, 'api_error', 'mid-stream');
    let fallbackCalls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw new Error('not used');
          },
          stream: () => streamThatRejects(died, [TEXT]),
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => {
          fallbackCalls += 1;
          return {
            messages: {
              create: async () => {
                throw new Error('not used');
              },
              stream: () => streamOf([], { text: 'nope' }),
            },
          };
        },
      },
    );
    const stream = wrapped.messages.stream({ model: 'claude-sonnet-5-5' });
    const events: unknown[] = [];
    await quiet(async () => {
      await expect(
        (async () => {
          for await (const event of stream) events.push(event);
        })(),
      ).rejects.toThrow(/mid-stream/);
      await expect(stream.finalMessage()).rejects.toThrow(/mid-stream/);
    });
    expect(events).toEqual([TEXT]);
    expect(fallbackCalls).toBe(0);
  });
});

describe('gemini signatures on failover', () => {
  function signedTurn() {
    const text: { type: string; text: string; citations: null; _gemini_signature?: string } = {
      type: 'text',
      text: 'looking',
      citations: null,
    };
    Object.defineProperty(text, '_gemini_signature', {
      value: 'text-sig',
      enumerable: true,
    });
    const tool = {
      type: 'tool_use' as const,
      id: 'c1',
      name: 'pick',
      input: { n: 1 },
      _gemini_signature: 'tool-sig',
    };
    const nested: { type: string; text: string; _gemini_signature?: string } = {
      type: 'text',
      text: 'note',
    };
    Object.defineProperty(nested, '_gemini_signature', {
      value: 'nested-sig',
      enumerable: true,
    });
    const assistant = { role: 'assistant' as const, content: [text, tool] };
    const params = {
      model: 'gemini-4-hydrogen',
      max_tokens: 8,
      messages: [
        { role: 'user' as const, content: 'find a camp' },
        assistant,
        {
          role: 'user' as const,
          content: [{ type: 'tool_result' as const, tool_use_id: 'c1', content: [nested] }],
        },
      ],
    };
    return { params, assistant, text, tool, nested };
  }

  function failover(provider: 'bedrock' | 'gemini', seen: unknown[]) {
    const primarySeen: unknown[] = [];
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async (incoming: unknown) => {
            primarySeen.push(incoming);
            throw fail(500, 'api_error');
          },
          stream: (incoming: unknown) => {
            primarySeen.push(incoming);
            return streamThatRejects(fail(500, 'api_error'));
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'gemini',
        fallback: {
          provider,
          model: provider === 'gemini' ? 'gemini-4-carbon' : 'claude-haiku-5-5',
        },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async (incoming: unknown) => {
              seen.push(incoming);
              return { text: 'from-fallback' };
            },
            stream: (incoming: unknown) => {
              seen.push(incoming);
              return streamOf([TEXT], { text: 'from-fallback' });
            },
          },
        }),
      },
    );
    return { wrapped, primarySeen };
  }

  it('drops Gemini signatures on a Bedrock fallback and leaves the caller messages intact', async () => {
    const { params, assistant, text, tool, nested } = signedTurn();
    const seen: unknown[] = [];
    const { wrapped, primarySeen } = failover('bedrock', seen);
    await expect(wrapped.messages.create(params)).resolves.toEqual({ text: 'from-fallback' });
    const stream = wrapped.messages.stream(params);
    await quiet(async () => {
      await expect(stream.finalMessage()).resolves.toEqual({ text: 'from-fallback' });
    });
    expect(primarySeen).toEqual([params, params]);
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(JSON.stringify(request)).not.toContain('_gemini_signature');
      expect(request).toMatchObject({
        model: 'claude-haiku-5-5',
        messages: [
          { role: 'user', content: 'find a camp' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'looking', citations: null },
              { type: 'tool_use', id: 'c1', name: 'pick', input: { n: 1 } },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'c1',
                content: [{ type: 'text', text: 'note' }],
              },
            ],
          },
        ],
      });
    }
    expect(text._gemini_signature).toBe('text-sig');
    expect(tool._gemini_signature).toBe('tool-sig');
    expect(nested._gemini_signature).toBe('nested-sig');
    expect(params.messages).toContain(assistant);
    expect(assistant.content).toEqual([text, tool]);
  });

  it('keeps Gemini signatures when the fallback is Gemini', async () => {
    const { params, assistant, text, tool, nested } = signedTurn();
    const seen: unknown[] = [];
    const { wrapped } = failover('gemini', seen);
    await expect(wrapped.messages.create(params)).resolves.toEqual({ text: 'from-fallback' });
    expect(seen).toHaveLength(1);
    const request = seen[0] as {
      model: string;
      messages: typeof params.messages;
    };
    expect(request.model).toBe('gemini-4-carbon');
    expect(request.messages).toBe(params.messages);
    expect(request.messages).toContain(assistant);
    expect(assistant.content).toEqual([text, tool]);
    expect(text._gemini_signature).toBe('text-sig');
    expect(tool._gemini_signature).toBe('tool-sig');
    expect(nested._gemini_signature).toBe('nested-sig');
    expect(JSON.stringify(request)).toContain('"_gemini_signature":"text-sig"');
    expect(JSON.stringify(request)).toContain('"_gemini_signature":"tool-sig"');
    expect(JSON.stringify(request)).toContain('"_gemini_signature":"nested-sig"');
  });
});

describe('one failover, then stop', () => {
  it('a Bedrock 429 retries twice, asks Gemini once more, then stops', async () => {
    let calls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            calls += 1;
            throw fail(429, 'rate_limit_error', 'enforced spend limit');
          },
        },
      },
      {
        taskClass: 'background_classify_extract',
        from: 'gemini',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        timeout: 1000,
        random: () => 0,
        sleep: async () => {},
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              calls += 1;
              throw fail(429, 'rate_limit_error', 'quota exceeded');
            },
          },
        }),
      },
    );
    await expect(
      quiet(() => wrapped.messages.create({ model: 'claude-haiku-5-5' })),
    ).rejects.toMatchObject({ status: 429 });
    // One Gemini failure, three Bedrock attempts, one Gemini retry. Then the error.
    expect(calls).toBe(5);
  });
});

describe('stream failover does not double-send', () => {
  it.each([
    ['timeout', Object.assign(new Error('timed out'), { name: 'APIConnectionTimeoutError' })],
    ['5xx', fail(503, 'api_error')],
    ['400', fail(400, 'invalid_request_error', 'schema')],
    ['credit', fail(400, 'invalid_request_error', 'credit balance too low')],
  ])('a %s before any event is one fallback reply', async (_label, error) => {
    let fallback = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw new Error('not used');
          },
          stream: () => streamThatRejects(error),
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'gemini',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              throw new Error('not used');
            },
            stream: () => {
              fallback += 1;
              return streamOf([TEXT], {
                text: 'from-fallback',
                content: [{ type: 'text', text: 'from-fallback' }],
              });
            },
          },
        }),
      },
    );
    const stream = wrapped.messages.stream({ model: 'claude-sonnet-5-5' });
    const events: unknown[] = [];
    await quiet(async () => {
      for await (const event of stream) events.push(event);
    });
    expect(fallback).toBe(1);
    expect(events).toEqual([TEXT]);
    const message = (await stream.finalMessage()) as { text: string };
    expect(message.text).toBe('from-fallback');
  });

  it('text already pushed is not followed by the other provider', async () => {
    let fallback = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw new Error('not used');
          },
          stream: () => streamThatRejects(fail(503, 'api_error'), [TEXT]),
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'gemini',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => {
          fallback += 1;
          return {
            messages: {
              create: async () => {
                throw new Error('not used');
              },
              stream: () => streamOf([], { text: 'second' }),
            },
          };
        },
      },
    );
    const stream = wrapped.messages.stream({ model: 'claude-sonnet-5-5' });
    const events: unknown[] = [];
    await quiet(async () => {
      await expect(
        (async () => {
          for await (const event of stream) events.push(event);
        })(),
      ).rejects.toMatchObject({ status: 503 });
    });
    expect(events).toEqual([TEXT]);
    expect(fallback).toBe(0);
  });

  it('a timeout after message_start still fails over, and that preamble is not forwarded', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'APIConnectionTimeoutError' });
    const preamble = { type: 'message_start', message: { id: 'msg_primary' } };
    let fallback = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw new Error('not used');
          },
          stream: () => streamThatRejects(timeout, [preamble]),
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'gemini',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              throw new Error('not used');
            },
            stream: () => {
              fallback += 1;
              return streamOf([TEXT], {
                text: 'from-fallback',
                content: [{ type: 'text', text: 'from-fallback' }],
              });
            },
          },
        }),
      },
    );
    const stream = wrapped.messages.stream({ model: 'claude-sonnet-5-5' });
    const events: unknown[] = [];
    await quiet(async () => {
      for await (const event of stream) events.push(event);
    });
    expect(fallback).toBe(1);
    expect(events).toEqual([TEXT]);
    expect(JSON.stringify(events)).not.toContain('msg_primary');
    const message = (await stream.finalMessage()) as { text: string };
    expect(message.text).toBe('from-fallback');
  });
});

describe('circuit breaker', () => {
  function wrapped(options: {
    failTimes: number;
    logs: string[];
    now: () => number;
    env: Record<string, string>;
  }) {
    let primary = 0;
    let fallback = 0;
    const client = withProviderFailover(
      {
        messages: {
          create: async () => {
            primary += 1;
            if (primary <= options.failTimes) throw fail(403, 'permission_error');
            return { text: 'primary' };
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: (line: string) => options.logs.push(line),
        env: options.env,
        now: options.now,
        buildFallback: () => ({
          messages: {
            create: async () => {
              fallback += 1;
              return { text: 'fallback' };
            },
          },
        }),
      },
    );
    return {
      client,
      primary: () => primary,
      fallback: () => fallback,
    };
  }

  it('skips the primary after N failures, then probes once the cooldown has passed', async () => {
    const logs: string[] = [];
    let now = 0;
    const { client, primary, fallback } = wrapped({
      failTimes: 2,
      logs,
      now: () => now,
      env: { MODEL_CIRCUIT_FAILURES: '2', MODEL_CIRCUIT_COOLDOWN_MS: '1000' },
    });
    await expect(client.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'fallback',
    });
    await expect(client.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'fallback',
    });
    expect(primary()).toBe(2);
    expect(logs.some((line) => line.includes('"to":"open"'))).toBe(true);
    await expect(client.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'fallback',
    });
    expect(primary()).toBe(2);
    expect(fallback()).toBe(3);
    now = 1000;
    await expect(client.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'primary',
    });
    expect(primary()).toBe(3);
    expect(logs.some((line) => line.includes('"to":"half_open"'))).toBe(true);
    expect(
      logs.some((line) => line.includes('"from":"half_open"') && line.includes('"to":"closed"')),
    ).toBe(true);
  });

  it('counts a timeout, and a mid-stream error, toward the same breaker', async () => {
    const logs: string[] = [];
    let creates = 0;
    let streams = 0;
    let fallbackStreams = 0;
    const timeout = Object.assign(new Error('timed out'), { name: 'APIConnectionTimeoutError' });
    const mid = fail(500, 'api_error', 'mid-stream');
    const wrappedClient = withProviderFailover(
      {
        messages: {
          create: async () => {
            creates += 1;
            throw timeout;
          },
          stream: () => {
            streams += 1;
            return streamThatRejects(mid, [TEXT]);
          },
        },
      },
      {
        taskClass: 'hard_reasoning_rules',
        from: 'bedrock',
        fallback: { provider: 'anthropic', model: 'claude-haiku-5-5' },
        log: (line: string) => logs.push(line),
        env: { MODEL_CIRCUIT_FAILURES: '2', MODEL_CIRCUIT_COOLDOWN_MS: '60000' },
        now: () => 0,
        buildFallback: () => ({
          messages: {
            create: async () => ({ text: 'fallback' }),
            stream: () => {
              fallbackStreams += 1;
              return streamOf([], { text: 'fallback' });
            },
          },
        }),
      },
    );
    await expect(wrappedClient.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'fallback',
    });
    const stream = wrappedClient.messages.stream({ model: 'claude-sonnet-5-5' });
    await expect(stream.finalMessage()).rejects.toThrow(/mid-stream/);
    expect(fallbackStreams).toBe(0);
    await expect(wrappedClient.messages.create({ model: 'claude-sonnet-5-5' })).resolves.toEqual({
      text: 'fallback',
    });
    expect(creates).toBe(1);
    expect(streams).toBe(1);
    expect(
      logs.some((line) => line.includes('"provider":"bedrock"') && line.includes('"to":"open"')),
    ).toBe(true);
  });
});

describe('createRoutedClient', () => {
  it('is the Gemini client, on the default model, when no route is set', async () => {
    const seen: { url: string; body: string }[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env: { GEMINI_API_KEY: 'AQ.test' },
      fetch: async (input: string | URL | Request, init?: { body?: unknown }) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = typeof init?.body === 'string' ? init.body : '';
        seen.push({ url, body });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const message = await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(seen[0]?.url).toContain('generativelanguage.googleapis.com');
    expect(seen[0]?.url).toContain('gemini-4-hydrogen');
    expect(seen[0]?.url).not.toContain('api.anthropic.com');
    expect(message.model).toBe('gemini-4-hydrogen');
  });

  it('routes a parent-facing class to the Gemini runtime transport', async () => {
    const urls: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      env: { MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-4-carbon', GEMINI_API_KEY: 'AQ.test' },
      fetch: (async (url: string) => {
        urls.push(String(url));
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'hello' }],
    })) as { content: Array<{ text?: string }>; model: string };
    expect(message.content[0]?.text).toBe('hi');
    expect(message.model).toBe('gemini-4-carbon');
    expect(urls[0]).toContain('/models/gemini-4-carbon:generateContent');
    expect(
      (message as { [key: symbol]: { provider: string } })[Symbol.for('hale.servedRoute')],
    ).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-carbon',
    });
  });

  it('fails a claim-read Gemini timeout, 5xx, 400, and quota over to Bedrock Haiku 4.5 once', async () => {
    const cases = [
      { status: 503, body: { error: { message: 'unavailable' } } },
      { status: 400, body: { error: { message: 'schema' } } },
      { status: 400, body: { error: { message: 'Your credit balance is too low' } } },
      { status: 429, body: { error: { message: 'quota exceeded' } } },
    ];
    for (const failure of cases) {
      resetProviderCircuits();
      const hosts: string[] = [];
      const client = createRoutedClient({
        taskClass: 'background_classify_extract',
        timeout: 1000,
        maxRetries: 0,
        env: {
          MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-carbon',
          GEMINI_API_KEY: 'AQ.test',
          BEDROCK_AWS_REGION: 'us-east-1',
          BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        },
        fetch: (async (url: string | URL | Request) => {
          const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
          hosts.push(new URL(href).host);
          if (href.includes('generativelanguage.googleapis.com')) {
            return new Response(JSON.stringify(failure.body), {
              status: failure.status,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify(MESSAGE), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      const message = (await quiet(() =>
        client.messages.create({
          model: 'claude-haiku-5-5',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'read' }],
        }),
      )) as unknown as { [key: symbol]: { provider: string; model: string } };
      expect(hosts[0]).toBe('generativelanguage.googleapis.com');
      expect(hosts[1]).toContain('bedrock');
      expect(hosts.some((host) => host.includes('ai-gateway'))).toBe(false);
      expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
        provider: 'bedrock',
        model: BEDROCK_FAILOVER_MODEL,
      });
    }
  });

  const FAST_HAIKU = {
    model: 'claude-haiku-5-5',
    max_tokens: 32,
    messages: [{ role: 'user' as const, content: 'fast' }],
    thinking: { type: 'disabled' as const },
    output_config: { effort: 'low' as const },
  };

  function bedrockEnv(extra: Record<string, string> = {}) {
    return {
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-hydrogen',
      GEMINI_API_KEY: 'AQ.test',
      BEDROCK_AWS_REGION: 'us-east-1',
      BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
      BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      MODEL_CIRCUIT_FAILURES: '1000000',
      ...extra,
    };
  }

  it('keeps a fast Haiku lane on Bedrock Haiku when the primary attempt aborts', async () => {
    resetProviderCircuits();
    const urls: string[] = [];
    const primary = new AbortController();
    const fallback = new AbortController();
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 5_000,
      maxRetries: 0,
      env: bedrockEnv(),
      fetch: (async (url: string | URL | Request, init?: { signal?: AbortSignal }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        urls.push(href);
        const abort = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          return Promise.reject(err);
        };
        if (init?.signal?.aborted) return abort();
        if (href.includes('generativelanguage.googleapis.com')) {
          await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          });
        }
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 40);
          const onAbort = () => {
            clearTimeout(timer);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const abortTimer = setTimeout(() => primary.abort(), 30);
    const message = (await quiet(() =>
      client.messages.create(
        FAST_HAIKU as Anthropic.MessageCreateParamsNonStreaming,
        { signal: primary.signal, fallbackSignal: fallback.signal } as Anthropic.RequestOptions,
      ),
    )) as unknown as { [key: symbol]: { provider: string; model: string } };
    clearTimeout(abortTimer);
    expect(urls[0]).toContain('generativelanguage.googleapis.com');
    expect(urls[1]).toContain('us.anthropic.claude-haiku-4-5');
    expect(urls.some((url) => url.includes('claude-opus-4-6'))).toBe(false);
    expect(fallback.signal.aborted).toBe(false);
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      model: 'claude-haiku-4-5',
    });
  });

  it('still fails a speak-lane Haiku call over to the Opus peer', async () => {
    resetProviderCircuits();
    const urls: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1_000,
      maxRetries: 0,
      env: bedrockEnv(),
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        urls.push(href);
        if (href.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ error: { message: 'schema' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await quiet(() =>
      client.messages.create({
        ...FAST_HAIKU,
        output_config: { effort: 'medium' },
      } as Anthropic.MessageCreateParamsNonStreaming),
    )) as unknown as { [key: symbol]: { provider: string; model: string } };
    expect(urls[1]).toContain(BEDROCK_FAILOVER_MODEL);
    expect(urls.some((url) => url.includes('claude-haiku-4-5'))).toBe(false);
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      model: BEDROCK_FAILOVER_MODEL,
    });
  });

  it('leaves an explicit non-Opus fallback in place on the fast lane', async () => {
    resetProviderCircuits();
    const urls: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1_000,
      maxRetries: 0,
      env: bedrockEnv({
        MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-sonnet-4-6',
      }),
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        urls.push(href);
        if (href.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ error: { message: 'schema' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await quiet(() =>
      client.messages.create(FAST_HAIKU as Anthropic.MessageCreateParamsNonStreaming),
    );
    expect(urls[1]).toContain('claude-sonnet-4-6');
    expect(urls.some((url) => url.includes('claude-haiku-4-5'))).toBe(false);
    expect(urls.some((url) => url.includes('claude-opus-4-6'))).toBe(false);
  });

  it('keeps the Gemini error when Bedrock refuses the model', async () => {
    resetProviderCircuits();
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-carbon',
        GEMINI_API_KEY: 'AQ.test',
        AI_GATEWAY_API_KEY: 'gw-test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        const status = href.includes('generativelanguage.googleapis.com') ? 503 : 403;
        return new Response(JSON.stringify({ error: { message: 'no access' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await expect(
      quiet(() =>
        client.messages.create({
          model: 'claude-haiku-5-5',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'read' }],
        }),
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(hosts[0]).toBe('generativelanguage.googleapis.com');
    expect(hosts[1]).toContain('bedrock');
    expect(hosts.some((host) => host.includes('ai-gateway'))).toBe(false);
  });

  it('returns the Gemini reply when Bedrock stays throttled', async () => {
    resetProviderCircuits();
    const sleeps: number[] = [];
    let gemini = 0;
    let bedrock = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      random: () => 0,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      env: {
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        MODEL_CIRCUIT_FAILURES: '10',
      },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          if (gemini === 1) {
            return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'from-gemini' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        bedrock += 1;
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'ThrottlingException', message: 'slow down' },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const message = (await quiet(() =>
      client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    )) as unknown as {
      content: Array<{ text?: string }>;
      [key: symbol]: { provider: string; model: string };
    };
    expect(message.content[0]?.text).toBe('from-gemini');
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    });
    expect(gemini).toBe(2);
    expect(bedrock).toBe(3);
    expect(sleeps).toEqual([80, 80]);
  });

  it('skips the Bedrock backoff when it would pass the turn deadline, and still asks Gemini', async () => {
    resetProviderCircuits();
    let bedrock = 0;
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 50,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => {
        throw new Error('backoff should not run past the deadline');
      },
      env: {
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        MODEL_CIRCUIT_FAILURES: '10',
      },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          if (gemini === 1) {
            return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'still-here' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        bedrock += 1;
        return new Response(JSON.stringify({ message: 'ThrottlingException' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await quiet(() =>
      client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    )) as { content: Array<{ text?: string }> };
    expect(message.content[0]?.text).toBe('still-here');
    expect(bedrock).toBe(1);
    expect(gemini).toBe(2);
  });

  it('appends short-bubble.md on the Bedrock parent-reply failover and logs a 400', async () => {
    resetProviderCircuits();
    const bodies: Array<{ href: string; body: { system?: unknown; thinking?: unknown } }> = [];
    const logs: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      log: (line: string) => logs.push(line),
      env: {
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        MODEL_CIRCUIT_FAILURES: '10',
      },
      fetch: (async (url: string | URL | Request, init?: { body?: unknown }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        const raw = typeof init?.body === 'string' ? init.body : '';
        bodies.push({ href, body: raw ? JSON.parse(raw) : {} });
        return new Response(JSON.stringify({ message: 'rejected' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await expect(
      quiet(() =>
        client.messages.create({
          model: 'claude-sonnet-5-5',
          max_tokens: 8,
          system: [{ type: 'text', text: 'Be brief.' }],
          thinking: { type: 'adaptive' },
          output_config: {
            effort: 'high',
            format: { type: 'json_schema', schema: { type: 'object' } },
          },
          messages: [{ role: 'user', content: 'hi' }],
        } as never),
      ),
    ).rejects.toMatchObject({ status: 400 });
    const system = JSON.stringify(bodies[0]?.body.system);
    expect(bodies[0]?.href).toContain(BEDROCK_FAILOVER_MODEL);
    expect(system).toContain('Be brief.');
    expect(system).toContain('Hard formatting limit');
    expect(system).toContain('80 characters or fewer');
    expect(bodies[0]?.body.thinking).toEqual({ type: 'adaptive' });
    const logged = logs.map((line) => JSON.parse(line));
    expect(logged).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'model_route_failover',
          failed: true,
          status: 400,
          fallback: 'bedrock',
        }),
      ]),
    );
  });

  it('keeps the Gemini error when Bedrock credentials are missing, and does not call Bedrock', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-carbon',
        GEMINI_API_KEY: 'AQ.test',
      },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await expect(
      quiet(() =>
        client.messages.create({
          model: 'claude-haiku-5-5',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'read' }],
        }),
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(hosts).toEqual(['generativelanguage.googleapis.com']);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
  });

  it('a claim-read Gemini timeout fails over to Bedrock Haiku before the budget is gone', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 200,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-carbon',
        GEMINI_API_KEY: 'AQ.test',
        AI_GATEWAY_API_KEY: 'gw-test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      fetch: (async (url: string | URL | Request, init?: { signal?: AbortSignal }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          await new Promise((_resolve, reject) => {
            const abort = () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await quiet(() =>
      client.messages.create({
        model: 'claude-haiku-5-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'read' }],
      }),
    );
    expect(hosts[0]).toBe('generativelanguage.googleapis.com');
    expect(hosts[1]).toContain('bedrock');
    expect(hosts.some((host) => host.includes('ai-gateway'))).toBe(false);
  });

  const GEMINI_BEDROCK_LANES = [
    ['parent_reply', 'MODEL_ROUTE_PARENT_REPLY', 'claude-sonnet-5-5'],
    ['background_classify_extract', 'MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT', 'claude-haiku-5-5'],
    ['browser_signup_agent', 'MODEL_ROUTE_BROWSER_SIGNUP_AGENT', 'claude-haiku-5-5'],
    ['eval_grader', 'MODEL_ROUTE_EVAL_GRADER', 'claude-opus-5-5'],
    ['find_search', 'MODEL_ROUTE_FIND_SEARCH', 'gemini-4-hydrogen'],
  ] as const;

  it.each(GEMINI_BEDROCK_LANES)(
    '%s caller %s fails over to Bedrock Haiku 4.5',
    async (taskClass, envKey, callerModel) => {
      resetProviderCircuits();
      const hosts: string[] = [];
      const client = createRoutedClient({
        taskClass,
        timeout: 1000,
        maxRetries: 1,
        env: {
          [envKey]: 'gemini:gemini-4-carbon',
          GEMINI_API_KEY: 'AQ.test',
          BEDROCK_AWS_REGION: 'us-east-1',
          BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        },
        fetch: (async (url: string | URL | Request) => {
          const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
          hosts.push(new URL(href).host);
          if (href.includes('generativelanguage.googleapis.com')) {
            return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify(MESSAGE), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      const message = (await quiet(() =>
        client.messages.create({
          model: callerModel,
          max_tokens: 8,
          system: 'Be brief.',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      )) as unknown as { [key: symbol]: { provider: string; model: string } };
      const geminiCalls = hosts.filter((host) =>
        host.includes('generativelanguage.googleapis.com'),
      );
      expect(geminiCalls).toHaveLength(taskClass === 'find_search' ? 2 : 1);
      expect(hosts[hosts.length - 1]).toContain('bedrock');
      expect(hosts.some((host) => host.includes('ai-gateway'))).toBe(false);
      expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
        provider: 'bedrock',
        model: BEDROCK_FAILOVER_MODEL,
      });
    },
  );

  it('retries one find 503 on Gemini before Bedrock, and refuses carbon', async () => {
    expect(
      resolveTaskRoute('find_search', { MODEL_ROUTE_FIND_SEARCH: 'gemini:gemini-4-carbon' }),
    ).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: 'default',
    });
    expect(
      resolveTaskRoute('find_search', {
        MODEL_ROUTE_FIND_SEARCH: 'gateway:google/gemini-4-hydrogen',
      }).provider,
    ).toBe('gemini');
    resetProviderCircuits();
    const hosts: string[] = [];
    let geminiAttempts = 0;
    const client = createRoutedClient({
      taskClass: 'find_search',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_FIND_SEARCH: 'gemini:gemini-4-hydrogen',
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          geminiAttempts += 1;
          if (geminiAttempts === 1) {
            return new Response(JSON.stringify({ error: { message: 'high demand' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'from gemini' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const body = typeof init?.body === 'string' ? init.body : '';
        expect(body).not.toContain('web_search');
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await quiet(() =>
      client.messages.create({
        model: 'gemini-4-hydrogen',
        max_tokens: 8,
        tools: [{ name: 'web_search', type: 'web_search_20250305', max_uses: 1 }],
        messages: [{ role: 'user', content: 'hi' }],
      } as Anthropic.MessageCreateParamsNonStreaming),
    );
    expect(hosts).toEqual([
      'generativelanguage.googleapis.com',
      'generativelanguage.googleapis.com',
    ]);
  });

  it('a Bedrock primary still fails over to Gemini, not the Gateway', async () => {
    resetProviderCircuits();
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'hard_reasoning_rules',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTES: JSON.stringify({
          hard_reasoning_rules: { route: 'bedrock:claude-opus-4-6' },
        }),
        GEMINI_API_KEY: 'AQ.test',
        AI_GATEWAY_API_KEY: 'gw-test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('bedrock')) {
          return new Response(JSON.stringify({ message: 'unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'from gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const message = (await quiet(() =>
      client.messages.create({
        model: 'claude-opus-5-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    )) as unknown as { [key: symbol]: { provider: string } };
    expect(hosts[0]).toContain('bedrock');
    expect(hosts[1]).toBe('generativelanguage.googleapis.com');
    expect(hosts.some((host) => host.includes('ai-gateway'))).toBe(false);
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
  });

  it('a parent-reply Gemini timeout before the first stream event is served by Bedrock', async () => {
    resetProviderCircuits();
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 200,
      maxRetries: 1,
      env: {
        MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-4-carbon',
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      fetch: (async (
        url: string | URL | Request,
        init?: { body?: unknown; signal?: AbortSignal },
      ) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          await new Promise((_resolve, reject) => {
            const abort = () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        if (href.includes('invoke-with-response-stream')) return bedrockStream('from bedrock');
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(typeof stream.finalMessage).toBe('function');
    const final = await quiet(() => stream.finalMessage());
    expect(hosts[0]).toBe('generativelanguage.googleapis.com');
    expect(hosts[1]).toContain('bedrock');
    expect(final.content).toEqual([{ type: 'text', text: 'from bedrock' }]);
    expect(
      (final as unknown as { [key: symbol]: { provider: string } })[Symbol.for('hale.servedRoute')],
    ).toMatchObject({ provider: 'bedrock', model: BEDROCK_FAILOVER_MODEL });
  });

  it('names the OpenAI-compatible slot and does not call it', () => {
    let called = false;
    expect(() =>
      createRoutedClient({
        taskClass: 'background_classify_extract',
        env: {
          MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'openai',
          OPENAI_COMPAT_BASE_URL: 'https://example.invalid/v1',
          OPENAI_COMPAT_MODEL: 'later',
        },
        fetch: async () => {
          called = true;
          throw new Error('fetch should not run');
        },
      }),
    ).toThrow(/not wired/);
    expect(called).toBe(false);
  });

  it('reads a route env change on the next call', async () => {
    const env: Record<string, string> = { GEMINI_API_KEY: 'AQ.test' };
    const seen: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env,
      fetch: async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seen.push(url);
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const params = {
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    await client.messages.create(params);
    env.MODEL_ROUTE_PARENT_REPLY = 'gemini:gemini-4-carbon';
    await client.messages.create(params);
    expect(seen[0]).toContain('gemini-4-hydrogen');
    expect(seen[1]).toContain('gemini-4-carbon');
    expect(seen[0]).not.toContain('gemini-4-carbon');
  });

  it('reads a fallback env change on the next call', async () => {
    resetProviderCircuits();
    const env: Record<string, string> = {
      GEMINI_API_KEY: 'AQ.test',
      BEDROCK_AWS_REGION: 'us-east-1',
      BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
      BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      MODEL_CIRCUIT_FAILURES: '10',
    };
    const seen: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env,
      fetch: async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seen.push(decodeURIComponent(url));
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const params = {
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    await client.messages.create(params);
    env.MODEL_FALLBACK_PARENT_REPLY = 'bedrock:claude-haiku-4-5';
    await client.messages.create(params);
    const bedrock = seen.filter((url) => url.includes('bedrock'));
    expect(bedrock[0]).toContain('us.anthropic.claude-opus-4-6-v1');
    expect(bedrock[0]).not.toContain('claude-haiku-4-5');
    expect(bedrock[1]).toContain('us.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(bedrock[1]).not.toContain('claude-opus-4-6');
  });

  function geminiSse(text: string) {
    const chunk = {
      candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  function bedrockStream(text: string) {
    const message = { ...MESSAGE, content: [{ type: 'text', text }] };
    const events = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    const codec = new EventStreamCodec(toUtf8, fromUtf8);
    const frames = events.map((event) =>
      codec.encode({
        headers: {
          ':message-type': { type: 'string', value: 'event' },
          ':event-type': { type: 'string', value: 'chunk' },
          ':content-type': { type: 'string', value: 'application/json' },
        },
        body: new TextEncoder().encode(
          JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') }),
        ),
      }),
    );
    const body = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0));
    let offset = 0;
    for (const frame of frames) {
      body.set(frame, offset);
      offset += frame.length;
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/vnd.amazon.eventstream' },
    });
  }

  it('returns the stream on the same turn for the Gemini default', async () => {
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env: { GEMINI_API_KEY: 'AQ.test' },
      fetch: async () => geminiSse('hello'),
    });
    const stream = client.messages.stream({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(typeof stream.finalMessage).toBe('function');
    const final = await stream.finalMessage();
    expect(final.content[0]).toMatchObject({ type: 'text', text: 'hello' });
  });

  it('streams a working primary when a fallback is set', async () => {
    let calls = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env: {
        GEMINI_API_KEY: 'AQ.test',
        MODEL_FALLBACK_PARENT_REPLY: 'bedrock:claude-haiku-4-5',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      fetch: async () => {
        calls += 1;
        return geminiSse('hello');
      },
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    });
    expect(typeof stream.finalMessage).toBe('function');
    const texts: string[] = [];
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        texts.push(event.delta.text);
      }
    }
    await expect(stream.finalMessage()).resolves.toMatchObject({
      content: [{ type: 'text', text: 'hello' }],
    });
    expect(texts).toEqual(['hello']);
    expect(calls).toBe(1);
  });

  it('fails a 403 stream and a 403 create over to Bedrock, and stream() stays synchronous', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env: {
        GEMINI_API_KEY: 'AQ.test',
        MODEL_FALLBACK_PARENT_REPLY: 'bedrock:claude-haiku-4-5',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        MODEL_CIRCUIT_FAILURES: '5',
      },
      fetch: async (input: string | URL | Request) => {
        const href =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          return new Response(
            JSON.stringify({ error: { message: 'no', status: 'PERMISSION_DENIED' } }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        if (href.includes('invoke-with-response-stream')) return bedrockStream('from-fallback');
        return new Response(
          JSON.stringify({ ...MESSAGE, content: [{ type: 'text', text: 'from-fallback' }] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    });
    const params = {
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    await quiet(async () => {
      const stream = client.messages.stream(params);
      expect(typeof stream.finalMessage).toBe('function');
      await expect(stream.finalMessage()).resolves.toMatchObject({
        content: [{ type: 'text', text: 'from-fallback' }],
      });
      await expect(client.messages.create(params)).resolves.toMatchObject({
        content: [{ type: 'text', text: 'from-fallback' }],
      });
    });
    expect(hosts.filter((host) => host.includes('bedrock')).length).toBeGreaterThanOrEqual(2);
    expect(hosts.some((host) => host.includes('ai-gateway'))).toBe(false);
  });
});

describe('gateway lane option (VIL-952)', () => {
  it('sends a gateway: route to the AI Gateway Messages surface with the gateway key', async () => {
    const seen: { url: string; auth: string | null; model: string }[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(url),
        auth: headers.get('x-api-key') ?? headers.get('authorization'),
        model: JSON.parse(String(init?.body)).model,
      });
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'deepseek/deepseek-v4-flash',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gateway:deepseek/deepseek-v4-flash',
        AI_GATEWAY_API_KEY: 'gw-test',
      },
      fetch: fetch as typeof globalThis.fetch,
      maxRetries: 0,
    });
    await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(seen[0]?.url).toBe('https://ai-gateway.vercel.sh/v1/messages');
    expect(seen[0]?.auth).toContain('gw-test');
    expect(seen[0]?.model).toBe('deepseek/deepseek-v4-flash');
  });
});
