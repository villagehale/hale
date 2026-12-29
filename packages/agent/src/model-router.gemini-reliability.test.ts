import { beforeEach, describe, expect, it } from 'vitest';
import { BEDROCK_FAILOVER_MODEL } from './claude-provider.mjs';
import { createRoutedClient, resetProviderCircuits } from './model-router.mjs';

const KEYS = {
  MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-4-hydrogen',
  MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-hydrogen',
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
};

const BEDROCK_MESSAGE = {
  id: 'msg_bedrock',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'from bedrock' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function geminiText(text: string, usage: Record<string, number> = {}) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 2,
        ...usage,
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function geminiEmpty(finishReason = 'STOP', thoughts = 0) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: thoughts > 0 ? [{ text: 'plan', thought: true }] : [{ text: '' }] },
          finishReason,
        },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 0,
        thoughtsTokenCount: thoughts,
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function geminiStatus(status: number) {
  return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function geminiSse(text: string, usage: Record<string, number> = {}) {
  const chunk = {
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, ...usage },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function geminiEmptySse(finishReason = 'MAX_TOKENS', thoughts = 4096) {
  const chunk = {
    candidates: [
      {
        content: { parts: thoughts > 0 ? [{ text: 'plan', thought: true }] : [{ text: '' }] },
        finishReason,
      },
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 0,
      thoughtsTokenCount: thoughts,
    },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collectStream(
  stream: AsyncIterable<{ type?: string }> & { finalMessage(): Promise<unknown> },
) {
  const types: string[] = [];
  for await (const event of stream) types.push(String(event.type ?? ''));
  const message = (await stream.finalMessage()) as {
    content: Array<{ text?: string }>;
    [key: symbol]: { provider: string };
  };
  return { types, message };
}

beforeEach(() => {
  resetProviderCircuits();
});

describe('Gemini primary reliability', () => {
  it('retries a Gemini 503 even when the caller set maxRetries to 0, and stays on Gemini', async () => {
    const hosts: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiStatus(503) : geminiText('from gemini');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { content: Array<{ text?: string }>; [key: symbol]: { provider: string } };
    expect(hosts).toEqual([
      'generativelanguage.googleapis.com',
      'generativelanguage.googleapis.com',
    ]);
    expect(message.content[0]).toMatchObject({ text: 'from gemini' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
  });

  it('retries a Gemini 429 on background_classify_extract before Bedrock', async () => {
    const hosts: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 12_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiStatus(429) : geminiText('classified');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'read' }],
    })) as { content: Array<{ text?: string }> };
    expect(hosts.filter((host) => host === 'generativelanguage.googleapis.com').length).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'classified' });
  });

  it('retries an empty Gemini 200 and stays on Gemini when the retry writes text', async () => {
    const hosts: string[] = [];
    const logs: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiEmpty('MAX_TOKENS', 4096) : geminiText('hello');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { content: Array<{ text?: string }>; [key: symbol]: { provider: string } };
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'hello' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
    expect(logs.some((line) => line.includes('"errorKind":"empty_reply"'))).toBe(true);
    expect(logs.some((line) => line.includes('"event":"model_route_failover"'))).toBe(false);
  });

  it('raises the Gemini output budget on an empty_reply retry after thinking used the first budget', async () => {
    const bodies: Array<{ maxOutputTokens?: number }> = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request, init?: { body?: unknown }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          const raw = typeof init?.body === 'string' ? init.body : '';
          bodies.push(raw ? JSON.parse(raw).generationConfig : {});
          return gemini === 1 ? geminiEmpty('MAX_TOKENS', 8000) : geminiText('after budget');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.maxOutputTokens ?? 0).toBeGreaterThan(bodies[0]?.maxOutputTokens ?? 0);
  });

  it('fails over to Bedrock Sonnet 4.6 only after Gemini empty_reply retries are spent', async () => {
    const hosts: string[] = [];
    const logs: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(href);
        if (href.includes('generativelanguage.googleapis.com')) return geminiEmpty();
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { [key: symbol]: { provider: string; model: string } };
    expect(
      hosts.filter((href) => href.includes('generativelanguage.googleapis.com')).length,
    ).toBeGreaterThan(1);
    expect(hosts.at(-1)).toContain('bedrock');
    expect(hosts.at(-1)).toContain('claude-sonnet-4-6');
    expect(hosts.at(-1)).not.toContain('claude-opus-4-6');
    expect(hosts.at(-1)).not.toContain('claude-sonnet-5-5');
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      model: BEDROCK_FAILOVER_MODEL,
    });
    expect(BEDROCK_FAILOVER_MODEL).toBe('us.anthropic.claude-sonnet-4-6');
    const failover = logs
      .map((line) => JSON.parse(line) as { event?: string; errorKind?: string })
      .find((row) => row.event === 'model_route_failover' && row.errorKind === 'empty_reply');
    expect(failover).toBeTruthy();
  });

  it('emits Gemini prompt-cache telemetry on model_route_call', async () => {
    const logs: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async () =>
        geminiText('cached', {
          promptTokenCount: 100,
          cachedContentTokenCount: 80,
          candidatesTokenCount: 4,
        })) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const call = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((row) => row.event === 'model_route_call' && row.outcome === 'ok');
    expect(call).toMatchObject({
      provider: 'gemini',
      promptTokens: 100,
      cachedTokens: 80,
      cacheHitTokens: 80,
      cacheHit: true,
      cacheHitRate: 0.8,
    });
  });

  it('records cacheHitTokens 0 on a parent_reply miss so hit rate can be compared', async () => {
    const logs: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async () =>
        geminiText('uncached', {
          promptTokenCount: 1200,
          candidatesTokenCount: 4,
        })) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const call = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((row) => row.event === 'model_route_call' && row.outcome === 'ok');
    expect(call).toMatchObject({
      class: 'parent_reply',
      provider: 'gemini',
      promptTokens: 1200,
      cachedTokens: 0,
      cacheHitTokens: 0,
      cacheHit: false,
      cacheHitRate: 0,
    });
  });

  it('retries a streamed Gemini 503 even when the caller set maxRetries to 0', async () => {
    const hosts: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiStatus(503) : geminiSse('from gemini');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const { message } = await collectStream(stream);
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'from gemini' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
  });

  it('retries a streamed empty Gemini reply and does not leak the empty preamble', async () => {
    const hosts: string[] = [];
    const logs: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiEmptySse() : geminiSse('hello');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const { types, message } = await collectStream(stream);
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(types.filter((type) => type === 'message_start')).toHaveLength(1);
    expect(message.content[0]).toMatchObject({ text: 'hello' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
    expect(logs.some((line) => line.includes('"errorKind":"empty_reply"'))).toBe(true);
    expect(logs.some((line) => line.includes('"event":"model_route_failover"'))).toBe(false);
  });

  it('emits Gemini prompt-cache telemetry on a streamed model_route_call', async () => {
    const logs: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async () =>
        geminiSse('cached', {
          promptTokenCount: 100,
          cachedContentTokenCount: 80,
          candidatesTokenCount: 4,
        })) as typeof fetch,
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    await collectStream(stream);
    const call = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((row) => row.event === 'model_route_call' && row.outcome === 'ok');
    expect(call).toMatchObject({
      provider: 'gemini',
      promptTokens: 100,
      cachedTokens: 80,
      cacheHitTokens: 80,
      cacheHit: true,
      cacheHitRate: 0.8,
    });
  });

  it('retries a parent-reply Gemini attempt timeout once and stays on Gemini when the retry writes', async () => {
    const hosts: string[] = [];
    const logs: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 40,
      maxRetries: 1,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async (url: string | URL | Request, init?: { signal?: AbortSignal }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          if (gemini === 1) return hangUntilAbort(init?.signal);
          return geminiText('from gemini retry');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { content: Array<{ text?: string }>; [key: symbol]: { provider: string } };
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'from gemini retry' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
    expect(logs.some((line) => line.includes('"outcome":"retry"'))).toBe(true);
    expect(logs.some((line) => line.includes('"event":"model_route_failover"'))).toBe(false);
  });

  it('fails over to Bedrock only after the Gemini timeout retry also times out', async () => {
    const hosts: string[] = [];
    const logs: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 40,
      maxRetries: 1,
      env: KEYS,
      log: (line: string) => logs.push(line),
      fetch: (async (url: string | URL | Request, init?: { signal?: AbortSignal }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          return hangUntilAbort(init?.signal);
        }
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { [key: symbol]: { provider: string } };
    expect(hosts.filter((host) => host === 'generativelanguage.googleapis.com')).toHaveLength(2);
    expect(hosts.at(-1)).toContain('bedrock');
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      outcome: 'failover',
      httpStatus: null,
      errorKind: 'APIConnectionTimeoutError',
      timeoutReason: 'attempt_timeout',
      geminiRetry: true,
    });
    const failover = logs
      .map((line) => JSON.parse(line) as { event?: string; timeoutReason?: string })
      .find((row) => row.event === 'model_route_failover');
    expect(failover).toMatchObject({ timeoutReason: 'attempt_timeout' });
  });

  it('retries a streamed parent-reply Gemini timeout once and stays on Gemini', async () => {
    const hosts: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 40,
      maxRetries: 1,
      env: KEYS,
      fetch: (async (url: string | URL | Request, init?: { signal?: AbortSignal }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          if (gemini === 1) return hangUntilAbort(init?.signal);
          return geminiSse('from gemini retry');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const stream = client.messages.stream({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const { message } = await collectStream(stream);
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'from gemini retry' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
  });

  it('retries a parent-reply Gemini 429 before Bedrock, and stays on Gemini when the retry writes', async () => {
    const hosts: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiStatus(429) : geminiText('from gemini');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { content: Array<{ text?: string }>; [key: symbol]: { provider: string } };
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'from gemini' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
  });

  it('retries a parent-reply Gemini 529 before Bedrock', async () => {
    const hosts: string[] = [];
    let gemini = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return gemini === 1 ? geminiStatus(529) : geminiText('from gemini');
        }
        throw new Error(`unexpected host ${href}`);
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { content: Array<{ text?: string }> };
    expect(gemini).toBe(2);
    expect(hosts.some((host) => host.includes('bedrock'))).toBe(false);
    expect(message.content[0]).toMatchObject({ text: 'from gemini' });
  });

  it('stamps the failover reason after Gemini 5xx retries are spent', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(href);
        if (href.includes('generativelanguage.googleapis.com')) return geminiStatus(503);
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as {
      [key: symbol]: {
        provider: string;
        httpStatus?: number;
        errorKind?: string;
        timeoutReason?: string | null;
        geminiRetry?: boolean;
      };
    };
    expect(hosts.filter((href) => href.includes('generativelanguage.googleapis.com')).length).toBeGreaterThan(
      1,
    );
    expect(hosts.at(-1)).toContain('bedrock');
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      outcome: 'failover',
      httpStatus: 503,
      errorKind: 'InternalServerError',
      timeoutReason: null,
      geminiRetry: true,
    });
  });

  it('stamps the failover reason after Gemini 429 retries are spent', async () => {
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) return geminiStatus(429);
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { [key: symbol]: Record<string, unknown> };
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      outcome: 'failover',
      httpStatus: 429,
      errorKind: 'RateLimitError',
      geminiRetry: true,
    });
  });

  it('stamps the empty-reply failover reason after Gemini empty retries are spent', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(href);
        if (href.includes('generativelanguage.googleapis.com')) return geminiEmpty();
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    })) as unknown as { [key: symbol]: Record<string, unknown> };
    expect(hosts.filter((href) => href.includes('generativelanguage.googleapis.com')).length).toBeGreaterThan(
      1,
    );
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      outcome: 'failover',
      httpStatus: 200,
      errorKind: 'empty_reply',
      timeoutReason: null,
      geminiRetry: true,
    });
  });

  it('still asks Gemini for a parent reply while the circuit is open', async () => {
    let gemini = 0;
    let bedrock = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: { ...KEYS, MODEL_CIRCUIT_FAILURES: '2', MODEL_CIRCUIT_COOLDOWN_MS: '60000' },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return geminiStatus(503);
        }
        bedrock += 1;
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const params = {
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    await client.messages.create(params);
    await client.messages.create(params);
    const geminiBefore = gemini;
    expect(geminiBefore).toBeGreaterThan(2);
    expect(bedrock).toBe(2);

    const recovered = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 0,
      env: { ...KEYS, MODEL_CIRCUIT_FAILURES: '2', MODEL_CIRCUIT_COOLDOWN_MS: '60000' },
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return geminiText('gemini still answers');
        }
        bedrock += 1;
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const message = (await recovered.messages.create(params)) as unknown as {
      content: Array<{ text?: string }>;
      [key: symbol]: { provider: string };
    };
    expect(gemini).toBeGreaterThan(geminiBefore);
    expect(bedrock).toBe(2);
    expect(message.content[0]).toMatchObject({ text: 'gemini still answers' });
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'gemini' });
  });

  it('does not retry a background Gemini timeout, and fails over to Bedrock', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 40,
      maxRetries: 0,
      env: KEYS,
      fetch: (async (url: string | URL | Request, init?: { signal?: AbortSignal }) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          return hangUntilAbort(init?.signal);
        }
        return new Response(JSON.stringify(BEDROCK_MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'read' }],
    });
    expect(hosts.filter((host) => host === 'generativelanguage.googleapis.com')).toHaveLength(1);
    expect(hosts.at(-1)).toContain('bedrock');
  });
});

function hangUntilAbort(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    const fail = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}
