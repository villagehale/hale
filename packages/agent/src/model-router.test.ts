import Anthropic from '@anthropic-ai/sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TASK_CLASSES,
  createRoutedClient,
  isFailoverError,
  resetProviderCircuits,
  resolveTaskFallback,
  resolveTaskRoute,
  triageEscalation,
  withProviderFailover,
} from './model-router.mjs';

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

describe('task routes default to today', () => {
  it('leaves every class on Anthropic, the caller model, and no fallback', () => {
    for (const taskClass of TASK_CLASSES) {
      expect(resolveTaskRoute(taskClass, {}, 'runtime')).toEqual({
        provider: 'anthropic',
        model: null,
        source: 'default',
      });
      expect(resolveTaskFallback(taskClass, {})).toBeNull();
    }
  });

  it('lets a per-class env beat the JSON table, and keeps the model id case', () => {
    const env = {
      MODEL_ROUTES: JSON.stringify({
        parent_reply: { route: 'bedrock:claude-sonnet-5-5', fallback: 'anthropic' },
      }),
      MODEL_ROUTE_PARENT_REPLY: 'anthropic:Claude-Sonnet',
    };
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'anthropic',
      model: 'Claude-Sonnet',
      source: 'MODEL_ROUTE_PARENT_REPLY',
    });
    expect(resolveTaskFallback('parent_reply', env)).toEqual({
      provider: 'anthropic',
      model: null,
    });
  });

  it('reads the grader provider without pinning a model', () => {
    expect(
      resolveTaskRoute('eval_grader', { EVAL_GRADER_PROVIDER: 'gemini' }, 'eval'),
    ).toMatchObject({ provider: 'gemini', model: null, source: 'EVAL_GRADER_PROVIDER' });
    expect(
      resolveTaskRoute('parent_reply', { EVAL_GRADER_PROVIDER: 'gemini' }, 'runtime').provider,
    ).toBe('anthropic');
  });

  it('runs a Preview or Development deploy with a Gemini key on Gemini, and never Prod', () => {
    const gemini = { GEMINI_API_KEY: 'AQ.test' };
    for (const deploy of ['preview', 'development']) {
      expect(resolveTaskRoute('parent_reply', { ...gemini, VERCEL_ENV: deploy })).toEqual({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        source: 'non_prod_default',
      });
    }
    expect(
      resolveTaskRoute('background_classify_extract', { ...gemini, VERCEL_ENV: 'preview' }),
    ).toMatchObject({ provider: 'gemini', model: 'gemini-3.8-flash' });
    expect(
      resolveTaskRoute('triage_relevance', { ...gemini, VERCEL_ENV: 'preview' }),
    ).toMatchObject({ provider: 'gemini', model: 'gemini-3.5-flash-lite' });
    // Prod, an unset VERCEL_ENV (CI, a laptop), no key, and the grader and slot classes stay put.
    for (const env of [
      { ...gemini, VERCEL_ENV: 'production' },
      { ...gemini },
      { VERCEL_ENV: 'preview' },
    ]) {
      expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
        provider: 'anthropic',
        source: 'default',
      });
    }
    expect(
      resolveTaskRoute('eval_grader', { ...gemini, VERCEL_ENV: 'preview' }, 'eval').provider,
    ).toBe('anthropic');
    expect(
      resolveTaskRoute('browser_signup_agent', { ...gemini, VERCEL_ENV: 'preview' }).provider,
    ).toBe('anthropic');
    expect(
      resolveTaskRoute('parent_reply', { ...gemini, VERCEL_ENV: 'preview' }, 'eval').provider,
    ).toBe('anthropic');
  });

  it('keeps an explicit route or LLM_PROVIDER over the Preview Gemini default', () => {
    const env = { GEMINI_API_KEY: 'AQ.test', VERCEL_ENV: 'preview' };
    expect(
      resolveTaskRoute('parent_reply', {
        ...env,
        MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
      }),
    ).toMatchObject({ provider: 'bedrock', source: 'MODEL_ROUTE_PARENT_REPLY' });
    expect(resolveTaskRoute('parent_reply', { ...env, LLM_PROVIDER: 'bedrock' })).toMatchObject({
      provider: 'bedrock',
      source: 'LLM_PROVIDER',
    });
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
      MODEL_ESCALATE_TRIAGE_RELEVANCE: 'anthropic:claude-sonnet-5-5',
      TRIAGE_RELEVANCE_MIN_CONFIDENCE: '0.7',
    };
    expect(triageEscalation(0.69, env)).toMatchObject({
      escalate: true,
      reason: 'below_threshold',
      route: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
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
          route: 'anthropic',
          escalate: 'anthropic:claude-haiku-5-5',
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
          model: provider === 'gemini' ? 'gemini-3.8-flash' : 'claude-haiku-5-5',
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
    expect(request.model).toBe('gemini-3.8-flash');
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
  it('a quota error on both providers is two calls, not a loop', async () => {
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
    expect(calls).toBe(2);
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
  it('is the Anthropic client, with the caller model, when no route is set', async () => {
    const seen: { url: string; body: string }[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'test-key',
      timeout: 1000,
      maxRetries: 0,
      env: {},
      fetch: async (input: string | URL | Request, init?: { body?: unknown }) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = typeof init?.body === 'string' ? init.body : '';
        seen.push({ url, body });
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(seen[0]?.url).toContain('api.anthropic.com');
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ model: 'claude-haiku-5-5' });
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

  it('fails a claim-read Gemini timeout, 5xx, 400, and quota over to Gateway Haiku once', async () => {
    const cases = [
      { status: 503, body: { error: { message: 'unavailable' } } },
      { status: 400, body: { error: { message: 'schema' } } },
      { status: 400, body: { error: { message: 'Your credit balance is too low' } } },
      { status: 429, body: { error: { message: 'quota exceeded' } } },
    ];
    for (const failure of cases) {
      resetProviderCircuits();
      const hosts: string[] = [];
      const models: string[] = [];
      const client = createRoutedClient({
        taskClass: 'background_classify_extract',
        timeout: 1000,
        maxRetries: 0,
        env: {
          MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
          GEMINI_API_KEY: 'AQ.test',
          AI_GATEWAY_API_KEY: 'gw-test',
          BEDROCK_AWS_REGION: 'us-east-1',
          BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        },
        fetch: (async (url: string | URL | Request, init?: { body?: unknown }) => {
          const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
          hosts.push(new URL(href).host);
          const raw = typeof init?.body === 'string' ? init.body : '{}';
          models.push(JSON.parse(raw).model as string);
          if (href.includes('generativelanguage.googleapis.com')) {
            return new Response(JSON.stringify(failure.body), {
              status: failure.status,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ...MESSAGE, model: 'anthropic/claude-haiku-5.5' }), {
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
      )) as unknown as { model: string; [key: symbol]: { provider: string; model: string } };
      expect(hosts).toEqual(['generativelanguage.googleapis.com', 'ai-gateway.vercel.sh']);
      expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
      expect(models[1]).toBe('anthropic/claude-haiku-5.5');
      expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
        provider: 'gateway',
        model: 'anthropic/claude-haiku-5.5',
      });
      expect(message.model).toBe('anthropic/claude-haiku-5.5');
    }
  });

  it('keeps the Gemini error when Gateway Claude refuses the model', async () => {
    resetProviderCircuits();
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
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
    expect(hosts).toEqual(['generativelanguage.googleapis.com', 'ai-gateway.vercel.sh']);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
  });

  it('keeps the Gemini error when the Gateway key is missing, and does not call Bedrock', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
        GEMINI_API_KEY: 'AQ.test',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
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

  it('a claim-read Gemini timeout fails over to Gateway Haiku before the budget is gone', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 200,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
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
    expect(hosts).toEqual(['generativelanguage.googleapis.com', 'ai-gateway.vercel.sh']);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
  });

  const GEMINI_GATEWAY_LANES = [
    [
      'parent_reply',
      'MODEL_ROUTE_PARENT_REPLY',
      'claude-sonnet-5-5',
      'anthropic/claude-sonnet-5.5',
    ],
    ['parent_reply', 'MODEL_ROUTE_PARENT_REPLY', 'claude-haiku-5-5', 'anthropic/claude-sonnet-5.5'],
    [
      'background_classify_extract',
      'MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT',
      'claude-haiku-5-5',
      'anthropic/claude-haiku-5.5',
    ],
    [
      'background_classify_extract',
      'MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT',
      'claude-sonnet-5-5',
      'anthropic/claude-sonnet-5.5',
    ],
    [
      'background_classify_extract',
      'MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT',
      'claude-opus-5-5',
      'anthropic/claude-opus-5.5',
    ],
    [
      'background_classify_extract',
      'MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT',
      'not-a-claude-id',
      'anthropic/claude-haiku-5.5',
    ],
    [
      'hard_reasoning_rules',
      'MODEL_ROUTE_HARD_REASONING_RULES',
      'claude-opus-5-5',
      'anthropic/claude-opus-5.5',
    ],
    [
      'vision_photos_flyers',
      'MODEL_ROUTE_VISION_PHOTOS_FLYERS',
      'claude-sonnet-5-5',
      'anthropic/claude-sonnet-5.5',
    ],
    [
      'triage_relevance',
      'MODEL_ROUTE_TRIAGE_RELEVANCE',
      'claude-haiku-5-5',
      'anthropic/claude-haiku-5.5',
    ],
    [
      'browser_signup_agent',
      'MODEL_ROUTE_BROWSER_SIGNUP_AGENT',
      'claude-haiku-5-5',
      'anthropic/claude-haiku-5.5',
    ],
    ['eval_grader', 'MODEL_ROUTE_EVAL_GRADER', 'claude-opus-5-5', 'anthropic/claude-opus-5.5'],
    ['eval_grader', 'MODEL_ROUTE_EVAL_GRADER', 'claude-haiku-5-5', 'anthropic/claude-haiku-5.5'],
  ] as const;

  it.each(GEMINI_GATEWAY_LANES)(
    '%s (%s) caller %s fails over to %s and never Bedrock',
    async (taskClass, envKey, callerModel, gatewayModel) => {
      resetProviderCircuits();
      const hosts: string[] = [];
      const bodies: Array<{ model?: string; system?: unknown }> = [];
      const client = createRoutedClient({
        taskClass,
        timeout: 1000,
        maxRetries: 1,
        env: {
          [envKey]: 'gemini:gemini-3.8-flash',
          GEMINI_API_KEY: 'AQ.test',
          AI_GATEWAY_API_KEY: 'gw-test',
          BEDROCK_AWS_REGION: 'us-east-1',
          BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        },
        fetch: (async (url: string | URL | Request, init?: { body?: unknown }) => {
          const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
          hosts.push(new URL(href).host);
          const raw = typeof init?.body === 'string' ? init.body : '{}';
          bodies.push(JSON.parse(raw) as { model?: string; system?: unknown });
          if (href.includes('generativelanguage.googleapis.com')) {
            return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ...MESSAGE, model: gatewayModel }), {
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
      expect(hosts).toEqual(['generativelanguage.googleapis.com', 'ai-gateway.vercel.sh']);
      expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
      expect(bodies[1]?.model).toBe(gatewayModel);
      expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
        provider: 'gateway',
        model: gatewayModel,
      });
      const system = JSON.stringify(bodies[1]?.system ?? '');
      if (taskClass === 'parent_reply') {
        expect(system).toContain('Hard formatting limit');
      } else {
        expect(system).toBe(JSON.stringify('Be brief.'));
      }
    },
  );

  it('a Bedrock primary still fails over to Gemini, not the Gateway', async () => {
    resetProviderCircuits();
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'hard_reasoning_rules',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_ROUTE_HARD_REASONING_RULES: 'bedrock:claude-opus-5-5',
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

  it('a parent-reply Gemini timeout before the first stream event is served by Gateway Claude', async () => {
    resetProviderCircuits();
    const hosts: string[] = [];
    const bodies: Array<{ model?: string; system?: unknown }> = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 200,
      maxRetries: 1,
      env: {
        MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-3.8-flash',
        GEMINI_API_KEY: 'AQ.test',
        AI_GATEWAY_API_KEY: 'gw-test',
      },
      fetch: (async (
        url: string | URL | Request,
        init?: { body?: unknown; signal?: AbortSignal },
      ) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        bodies.push(JSON.parse(raw) as { model?: string; system?: unknown });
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
        return sse('from gateway');
      }) as typeof fetch,
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const final = await quiet(() => stream.finalMessage());
    expect(hosts.map((host) => host.split('.')[0])).toEqual(['generativelanguage', 'ai-gateway']);
    expect(final.content).toEqual([{ type: 'text', text: 'from gateway' }]);
    expect(bodies[1]?.model).toBe('anthropic/claude-sonnet-5.5');
    expect(JSON.stringify(bodies[1]?.system)).toContain('Hard formatting limit');
    expect(JSON.stringify(bodies[1]?.system)).toContain('80 characters or fewer');
    expect(JSON.stringify(bodies[0]?.system ?? '')).not.toContain('Hard formatting limit');
    expect(
      (final as unknown as { [key: symbol]: { provider: string } })[Symbol.for('hale.servedRoute')],
    ).toMatchObject({ provider: 'gateway', model: 'anthropic/claude-sonnet-5.5' });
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

  it('reads a fallback env change on the next call', async () => {
    const env: Record<string, string> = {};
    const seen: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'test-key',
      timeout: 1000,
      maxRetries: 0,
      env,
      fetch: async (_input: string | URL | Request, init?: { body?: unknown }) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        seen.push(JSON.parse(body).model);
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
    env.MODEL_ROUTE_PARENT_REPLY = 'anthropic:claude-opus-5-5';
    await client.messages.create(params);
    expect(seen).toEqual(['claude-haiku-5-5', 'claude-opus-5-5']);
  });

  function sse(text: string) {
    const message = {
      ...MESSAGE,
      content: [{ type: 'text', text }],
    };
    const events: Array<[string, object]> = [
      ['message_start', { message: { ...message, content: [], stop_reason: null } }],
      ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { index: 0, delta: { type: 'text_delta', text } }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
      ['message_stop', {}],
    ];
    const body = events
      .map(
        ([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`,
      )
      .join('');
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'request-id': 'req_test' },
    });
  }

  it('streams with the SDK when no fallback is set', async () => {
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'test-key',
      timeout: 1000,
      maxRetries: 0,
      env: {},
      fetch: async () => sse('hello'),
    });
    const stream = client.messages.stream({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(typeof stream.finalMessage).toBe('function');
    const final = await stream.finalMessage();
    expect(final.content).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('streams a working primary when a fallback is set', async () => {
    let calls = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'test-key',
      timeout: 1000,
      maxRetries: 0,
      env: { MODEL_FALLBACK_PARENT_REPLY: 'anthropic:claude-haiku-5-5' },
      fetch: async () => {
        calls += 1;
        return sse('hello');
      },
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    });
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

  it('fails a 403 stream and a 403 create over to the fallback model', async () => {
    const models: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'test-key',
      timeout: 1000,
      maxRetries: 0,
      env: {
        MODEL_FALLBACK_PARENT_REPLY: 'anthropic:claude-haiku-5-5',
        MODEL_CIRCUIT_FAILURES: '5',
      },
      fetch: async (_input: string | URL | Request, init?: { body?: unknown }) => {
        const body = typeof init?.body === 'string' ? init.body : '{}';
        const model = JSON.parse(body).model as string;
        models.push(model);
        if (model === 'claude-sonnet-5-5') {
          return new Response(
            JSON.stringify({
              type: 'error',
              error: { type: 'permission_error', message: 'no' },
            }),
            {
              status: 403,
              headers: { 'content-type': 'application/json', 'request-id': 'req_denied' },
            },
          );
        }
        if (JSON.parse(body).stream === true) return sse('from-fallback');
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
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
        content: MESSAGE.content,
      });
    });
    expect(models).toEqual([
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ]);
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
