import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  SEARCH_FIRST,
  createGeminiClient,
  geminiRequestBody,
  unescapedArgs,
} from './gemini-provider.mjs';
import { createRoutedClient, resetProviderCircuits } from './model-router.mjs';

// biome-ignore lint/suspicious/noExplicitAny: assertions read loose provider JSON
type Loose = any;
type Call = { url: string; init?: RequestInit };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fakeFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, impl };
}

function bodyOf(call: Call | undefined): Loose {
  return JSON.parse(String(call?.init?.body ?? '{}'));
}

const PNG = 'iVBORw0KGgo=';

describe('geminiRequestBody', () => {
  it('translates system, turns, images, client tools, tool results and server tools', async () => {
    const body = (await geminiRequestBody({
      model: 'gemini-4-carbon',
      max_tokens: 400,
      system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      tool_choice: { type: 'tool', name: 'pick' },
      tools: [
        { name: 'pick', description: 'pick one', input_schema: { type: 'object', properties: {} } },
        { name: 'web_search', type: 'web_search_20250305', max_uses: 3 },
        { name: 'web_fetch', type: 'web_fetch_20260209' },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
            { type: 'text', text: 'what is this?' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'pick', input: { a: 1 } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }],
        },
      ],
    })) as Loose;
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Be brief.' }] });
    expect(body.contents).toEqual([
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: PNG } }, { text: 'what is this?' }],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'toolu_1', name: 'pick', args: { a: 1 } },
            thoughtSignature: 'skip_thought_signature_validator',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'toolu_1', name: 'pick', response: { result: 'done' } } },
        ],
      },
    ]);
    expect(body.tools).toEqual([
      { google_search: {} },
      { url_context: {} },
      {
        functionDeclarations: [
          {
            name: 'pick',
            description: 'pick one',
            parametersJsonSchema: { type: 'object', properties: {} },
          },
        ],
      },
    ]);
    expect(body.toolConfig).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['pick'] },
      includeServerSideToolInvocations: true,
    });
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium' });
    expect(body.generationConfig.maxOutputTokens).toBeGreaterThanOrEqual(400);
  });

  it('thinks low on the step that writes a find up, and keeps the level elsewhere', async () => {
    const lane = {
      model: 'gemini-4-hydrogen',
      max_tokens: 2000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      tools: [{ name: 'search_village', description: 'x', input_schema: { type: 'object' } }],
    };
    const afterFind = (await geminiRequestBody({
      ...lane,
      messages: [
        { role: 'user', content: 'swim this winter?' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'search_village', input: {} }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '[]' }] },
      ],
    })) as { generationConfig: { thinkingConfig: unknown } };
    expect(afterFind.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    const firstStep = (await geminiRequestBody({
      ...lane,
      messages: [{ role: 'user', content: 'swim this winter?' }],
    })) as { generationConfig: { thinkingConfig: unknown } };
    expect(firstStep.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium' });
    const compose = (await geminiRequestBody({
      ...lane,
      tools: [{ name: 'activity_picks', description: 'x', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'activity_picks' },
      messages: [{ role: 'user', content: '{}' }],
    })) as { generationConfig: { thinkingConfig: unknown } };
    expect(compose.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
  });

  it('carries a JSON schema as responseJsonSchema', async () => {
    const schema = { type: 'object', properties: { kid: { type: 'boolean' } } };
    const body = (await geminiRequestBody({
      model: 'gemini-3.8-flash',
      max_tokens: 100,
      output_config: { format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: 'x' }],
    })) as Loose;
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseJsonSchema).toEqual(schema);
  });
});

describe('createGeminiClient', () => {
  it('returns tool_use with stop_reason tool_use and maps usage', async () => {
    const { impl } = fakeFetch(() =>
      json({
        candidates: [
          {
            content: {
              parts: [
                { text: 'thinking', thought: true },
                {
                  functionCall: { id: 'c1', name: 'pick', args: { n: 2 } },
                  thoughtSignature: 'sig',
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 6,
          cachedContentTokenCount: 2,
        },
      }),
    );
    const client = createGeminiClient({ apiKey: 'k', fetch: impl, model: 'gemini-4-carbon' });
    const message = (await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'x' }],
    })) as Anthropic.Message & { content: Array<Record<string, unknown>> };
    expect(message.stop_reason).toBe('tool_use');
    expect(message.content).toEqual([
      { type: 'tool_use', id: 'c1', name: 'pick', input: { n: 2 }, _gemini_signature: 'sig' },
    ]);
    expect(message.usage).toMatchObject({
      input_tokens: 8,
      output_tokens: 10,
      cache_read_input_tokens: 2,
    });
  });

  it('turns grounding into web_search_tool_result with the resolved URL, and reads url_context pages', async () => {
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc';
    const { impl } = fakeFetch((call) => {
      if (call.url === redirect) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://toronto.ca/skate' },
        });
      }
      if (call.url === 'https://toronto.ca/skate') {
        return new Response('<html><body><p>Learn to skate Saturdays 9am</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return json({
        candidates: [
          {
            content: { parts: [{ text: 'Saturdays at 9.' }] },
            finishReason: 'STOP',
            groundingMetadata: {
              webSearchQueries: ['toronto learn to skate'],
              groundingChunks: [{ web: { uri: redirect, title: 'toronto.ca' } }],
            },
            urlContextMetadata: {
              urlMetadata: [
                { retrievedUrl: redirect, urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
              ],
            },
          },
        ],
      });
    });
    const client = createGeminiClient({ apiKey: 'k', fetch: impl });
    const message = (await client.messages.create({
      model: 'gemini-3.8-flash',
      max_tokens: 100,
      tools: [
        { name: 'web_search', type: 'web_search_20250305' },
        { name: 'web_fetch', type: 'web_fetch_20260209' },
      ],
      messages: [{ role: 'user', content: 'skate?' }],
    })) as unknown as { content: Array<Loose>; usage: Loose };
    const search = message.content.find((b) => b.type === 'web_search_tool_result');
    expect(search?.content[0]).toMatchObject({
      type: 'web_search_result',
      url: 'https://toronto.ca/skate',
    });
    const page = message.content.find((b) => b.type === 'web_fetch_tool_result');
    expect(page?.content.type).toBe('web_fetch_result');
    expect(page?.content.content.source.data).toContain('Learn to skate Saturdays 9am');
    expect(typeof page?.content.retrieved_at).toBe('string');
    expect(message.content.at(-1)).toMatchObject({ type: 'text', text: 'Saturdays at 9.' });
    expect(message.usage.server_tool_use).toEqual({
      web_search_requests: 1,
      web_fetch_requests: 1,
    });
  });

  it('a streamed answer thinks low, and the same call unstreamed keeps its level', async () => {
    const sse =
      'data: {"candidates":[{"content":{"parts":[{"text":"Hi"}]},"finishReason":"STOP"}]}\r\n\r\n';
    const { calls, impl } = fakeFetch(
      () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const params = {
      model: 'gemini-4-hydrogen',
      max_tokens: 50,
      thinking: { type: 'adaptive' as const },
      output_config: { effort: 'high' as const },
      messages: [{ role: 'user' as const, content: 'what is on saturday' }],
    };
    const client = createGeminiClient({ apiKey: 'k', fetch: impl });
    const stream = client.messages.stream(params) as AsyncIterable<unknown> & {
      finalMessage(): Promise<unknown>;
    };
    for await (const _event of stream) {
      /* drain */
    }
    await stream.finalMessage();
    expect(bodyOf(calls[0]).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    const { calls: created, impl: createFetch } = fakeFetch(() =>
      json({
        candidates: [{ content: { parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }],
      }),
    );
    const plain = createGeminiClient({ apiKey: 'k', fetch: createFetch });
    await plain.messages.create(params);
    expect(bodyOf(created[0]).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium' });
  });

  it('streams text deltas and resolves finalMessage', async () => {
    const sse = [
      { candidates: [{ content: { parts: [{ text: 'Hel' }] } }] },
      {
        candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 },
      },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`)
      .join('');
    const { calls, impl } = fakeFetch(
      () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const client = createGeminiClient({ apiKey: 'k', fetch: impl });
    const stream = client.messages.stream({
      model: 'gemini-3.8-flash',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'hi' }],
    }) as AsyncIterable<Loose> & {
      finalMessage(): Promise<Loose>;
      on(e: string, f: (t: string) => void): unknown;
    };
    const texts: string[] = [];
    stream.on('text', (text) => texts.push(text));
    const types: string[] = [];
    for await (const event of stream) types.push(event.type);
    const final = await stream.finalMessage();
    expect(calls[0]?.url).toContain(':streamGenerateContent?alt=sse');
    expect(texts).toEqual(['Hel', 'lo']);
    expect(types[0]).toBe('message_start');
    expect(types).toContain('content_block_delta');
    expect(types.at(-1)).toBe('message_stop');
    expect(final.content).toEqual([{ type: 'text', text: 'Hello', citations: null }]);
    expect(final.stop_reason).toBe('end_turn');
  });

  it('maps a 429 to the SDK RateLimitError after its retry', async () => {
    const { calls, impl } = fakeFetch(() => json({ error: { message: 'quota' } }, 429));
    const client = createGeminiClient({ apiKey: 'k', fetch: impl, maxRetries: 1 });
    await expect(
      client.messages.create({
        model: 'gemini-3.8-flash',
        max_tokens: 5,
        messages: [{ role: 'user', content: 'x' }],
      }),
    ).rejects.toBeInstanceOf(Anthropic.RateLimitError);
    expect(calls).toHaveLength(2);
  });

  it('reports MAX_TOKENS as max_tokens and a blocked prompt as refusal', async () => {
    let n = 0;
    const { impl } = fakeFetch(() => {
      n += 1;
      return n === 1
        ? json({
            candidates: [{ content: { parts: [{ text: 'cut' }] }, finishReason: 'MAX_TOKENS' }],
          })
        : json({ promptFeedback: { blockReason: 'SAFETY' } });
    });
    const client = createGeminiClient({ apiKey: 'k', fetch: impl });
    const params = {
      model: 'gemini-3.8-flash',
      max_tokens: 5,
      messages: [{ role: 'user', content: 'x' }],
    };
    expect(((await client.messages.create(params)) as Anthropic.Message).stop_reason).toBe(
      'max_tokens',
    );
    expect(((await client.messages.create(params)) as { stop_reason: string }).stop_reason).toBe(
      'refusal',
    );
  });
});

describe('router failover to Gemini', () => {
  it('fails a billing 400 over to Gemini, server tools included', async () => {
    resetProviderCircuits();
    const { calls, impl } = fakeFetch((call) => {
      if (call.url.includes('api.anthropic.com')) {
        return json(
          {
            type: 'error',
            error: { type: 'billing_error', message: 'Your credit balance is too low' },
          },
          400,
        );
      }
      return json({
        candidates: [{ content: { parts: [{ text: 'found one' }] }, finishReason: 'STOP' }],
      });
    });
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'sk-ant-test',
      maxRetries: 0,
      fetch: impl,
      log: () => {},
      env: {
        ANTHROPIC_API_KEY: 'sk-ant-test',
        GEMINI_API_KEY: 'AQ.test',
        MODEL_FALLBACK_PARENT_REPLY: 'gemini:gemini-3.8-flash',
      },
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 50,
      tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      messages: [{ role: 'user', content: 'find' }],
    })) as Anthropic.Message;
    expect(message.content.at(-1)).toMatchObject({ type: 'text', text: 'found one' });
    expect(calls.some((call) => call.url.includes('gemini-3.8-flash:generateContent'))).toBe(true);
    expect(bodyOf(calls.find((call) => call.url.includes('generativelanguage'))).tools).toEqual([
      { google_search: {} },
    ]);
  });
});

describe('unescapedArgs (VIL-952)', () => {
  it('turns a typed-out line break back into a break, so no parent sees a backslash', () => {
    expect(unescapedArgs({ reply: 'Sounds sweet.\\n\\nWhat is your postal code?' })).toEqual({
      reply: 'Sounds sweet.\n\nWhat is your postal code?',
    });
  });
  it('leaves a string with a real break, or none typed out, byte for byte', () => {
    const value = { a: 'one\ntwo \\n kept', b: ['plain words'], n: 3, ok: true };
    expect(unescapedArgs(value)).toEqual(value);
  });
});

describe('search-only turns (VIL-952)', () => {
  it('asks for the search in the last user turn when web_search is the only tool', async () => {
    const body: Loose = await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      system: 'Find programs.',
      tools: [{ name: 'web_search', type: 'web_search_20250305', max_uses: 1 }],
      messages: [{ role: 'user', content: '{"subject":"swim"}' }],
    });
    expect(body.contents.at(-1).parts.at(-1).text).toBe(SEARCH_FIRST);
    expect(body.tools).toEqual([{ google_search: {} }]);
  });
  it('leaves a turn with function tools as it was', async () => {
    const body: Loose = await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      tools: [
        { name: 'web_search', type: 'web_search_20250305', max_uses: 1 },
        {
          name: 'lookup_week',
          description: 'week',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(JSON.stringify(body.contents)).not.toContain(SEARCH_FIRST);
  });
});
