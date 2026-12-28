import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  RETIRED_GEMINI_MODELS,
  createGeminiClient,
  geminiAttemptCapMs,
  geminiAttemptTimeoutMs,
  geminiRequestBody,
  geminiRetrySleepMs,
  liveGeminiModel,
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

  it('maps effort xhigh to thinkingLevel high and leaves the other levels alone', async () => {
    const bodyFor = async (extra: Record<string, unknown>) =>
      (await geminiRequestBody({
        model: 'gemini-4-hydrogen',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'x' }],
        ...extra,
      })) as Loose;
    const xhigh = await bodyFor({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
    });
    const max = await bodyFor({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' },
    });
    const low = await bodyFor({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    });
    const disabled = await bodyFor({
      thinking: { type: 'disabled' },
      output_config: { effort: 'xhigh' },
    });
    expect(xhigh.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'high' });
    expect(max.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'high' });
    expect(low.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    expect(disabled.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
  });

  it('gives child-event extraction enough output tokens for Gemini 4 thinking', async () => {
    const extraction = (await geminiRequestBody(
      {
        model: 'gemini-4-hydrogen',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'A space is now available in Saturday soccer.' }],
        output_config: {
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: {
                kind: { type: 'string' },
                quote_evidence: { type: 'string' },
              },
            },
          },
        },
      },
      { taskClass: 'background_classify_extract' },
    )) as Loose;
    const ordinary = (await geminiRequestBody(
      {
        model: 'gemini-4-hydrogen',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'x' }],
      },
      { taskClass: 'background_classify_extract' },
    )) as Loose;
    expect(extraction.generationConfig.maxOutputTokens).toBeGreaterThanOrEqual(24_576);
    expect(extraction.generationConfig.maxOutputTokens).toBeGreaterThan(
      ordinary.generationConfig.maxOutputTokens,
    );
    expect(extraction.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
  });

  it('keeps a parent reply on gemini-4-hydrogen at thinkingLevel low', async () => {
    const request = {
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    };
    const parent = (await geminiRequestBody(request, { taskClass: 'parent_reply' })) as Loose;
    const other = (await geminiRequestBody(request, {
      taskClass: 'hard_reasoning_rules',
    })) as Loose;
    expect(parent.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
      includeThoughts: false,
    });
    expect(other.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium' });
  });

  it('keeps a parent reply on Flash at thinkingLevel low when effort is high', async () => {
    const parent = (await geminiRequestBody(
      {
        model: 'gemini-4-hydrogen',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'x' }],
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
      },
      { taskClass: 'parent_reply' },
    )) as Loose;
    expect(parent.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
      includeThoughts: false,
    });
  });

  it('keeps intake triage on gemini-4-hydrogen at thinkingLevel low', async () => {
    const request = {
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'Hi! Is this Hale?' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    };
    const intake = (await geminiRequestBody(request, {
      taskClass: 'background_classify_extract',
    })) as Loose;
    expect(request.model).not.toBe('gemini-3.8-flash');
    expect(intake.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
  });

  it('sends thinkingLevel low when the router serves parent_reply on hydrogen', async () => {
    const bodies: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      env: { MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-4-hydrogen', GEMINI_API_KEY: 'AQ.test' },
      fetch: (async (_url: string, init?: RequestInit) => {
        bodies.push(typeof init?.body === 'string' ? init.body : '');
        return json({
          candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
        });
      }) as typeof fetch,
    });
    const params = {
      model: 'claude-sonnet-5-5',
      max_tokens: 50,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      messages: [{ role: 'user' as const, content: 'hello' }],
    };
    await client.messages.create(params as Anthropic.MessageCreateParamsNonStreaming);
    expect(JSON.parse(bodies[0] ?? '{}').generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
      includeThoughts: false,
    });
  });

  it('carries a JSON schema as responseJsonSchema', async () => {
    const schema = { type: 'object', properties: { kid: { type: 'boolean' } } };
    const body = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      output_config: { format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: 'x' }],
    })) as Loose;
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseJsonSchema).toEqual(schema);
  });

  it('sets function calling to NONE when the request offers no tools', async () => {
    const omitted = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'answer from what you already have' }],
    })) as Loose;
    const empty = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      tools: [],
      messages: [{ role: 'user', content: 'answer from what you already have' }],
    })) as Loose;
    expect(omitted.tools).toBeUndefined();
    expect(omitted.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(empty.tools).toBeUndefined();
    expect(empty.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
  });

  it('replays prior tool history as text when tools are empty', async () => {
    const body = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 100,
      tools: [],
      system: 'You may use search_village when tools are offered.',
      messages: [
        { role: 'user', content: 'what is on this weekend?' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'search_village', input: { query: 'swim' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'Parent and Tot Swim' },
          ],
        },
      ],
    })) as Loose;
    expect(body.tools).toBeUndefined();
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(JSON.stringify(body.contents)).not.toContain('functionCall');
    expect(JSON.stringify(body.contents)).not.toContain('functionResponse');
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'what is on this weekend?' }] },
      {
        role: 'model',
        parts: [{ text: 'Previous tool call search_village: {"query":"swim"}' }],
      },
      {
        role: 'user',
        parts: [{ text: 'Previous tool result search_village: Parent and Tot Swim' }],
      },
    ]);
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
      candidate_tokens: 4,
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
      model: 'gemini-4-hydrogen',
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
      model: 'gemini-4-hydrogen',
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

  it('keeps a stable Gemini prefix: tools and system stay ahead of the user turn', async () => {
    const first = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 50,
      system: [
        { type: 'text', text: 'Skill instructions.', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Flag addendum.' },
      ],
      tools: [{ name: 'reply', description: 'write', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: '{"nowIso":"2026-12-21T00:00:00.000Z"}' }],
    })) as Loose;
    const second = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 50,
      system: [
        { type: 'text', text: 'Skill instructions.', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Flag addendum.' },
      ],
      tools: [{ name: 'reply', description: 'write', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: '{"nowIso":"2026-12-21T00:00:01.000Z"}' }],
    })) as Loose;
    expect(first.systemInstruction).toEqual(second.systemInstruction);
    expect(first.tools).toEqual(second.tools);
    expect(JSON.stringify(first.systemInstruction)).not.toContain('nowIso');
    expect(first.contents[0].parts[0].text).toContain('nowIso');
    const wired = JSON.stringify(first);
    expect(wired.indexOf('"tools"')).toBeLessThan(wired.indexOf('"systemInstruction"'));
    expect(wired.indexOf('"systemInstruction"')).toBeLessThan(wired.indexOf('"contents"'));
    expect(wired.indexOf('"contents"')).toBeLessThan(wired.indexOf('"generationConfig"'));
  });

  it('keeps a shared onboarding prefix when the step changes', async () => {
    const shared = {
      languageHint: null,
      introduce: false,
      parentWords: 'M5V 2T6',
      recentTurns: [{ role: 'hale', body: 'What is your postal code?' }],
      order: ['postal', 'kids', 'ages'],
      facts: {
        placeLabel: 'M5V',
        scheduled: [],
        today: { date: '2026-12-22', label: 'Tuesday' },
      },
    };
    const request = (step: string, answering: string, known: Record<string, boolean>) => ({
      model: 'gemini-4-hydrogen',
      max_tokens: 50,
      system: 'Stable onboarding skill. '.repeat(40),
      tools: [{ name: 'reply', description: 'write', input_schema: { type: 'object' } }],
      messages: [
        {
          role: 'user' as const,
          content: JSON.stringify({
            step,
            ...shared,
            known,
            missing: answering === 'postal' ? ['postal', 'kids', 'ages'] : ['ages'],
            answering,
          }),
        },
      ],
    });
    const first = JSON.stringify(
      await geminiRequestBody(
        request('place', 'postal', { postal: false, kids: false, ages: false }),
      ),
    );
    const second = JSON.stringify(
      await geminiRequestBody(request('ages', 'ages', { postal: true, kids: true, ages: false })),
    );
    let diffAt = 0;
    const n = Math.min(first.length, second.length);
    while (diffAt < n && first[diffAt] === second[diffAt]) diffAt += 1;
    expect(diffAt).toBeGreaterThan(first.indexOf('"systemInstruction"'));
    expect(first.slice(0, diffAt)).toContain('Stable onboarding skill.');
    expect(first.slice(0, diffAt)).toContain('placeLabel');
    expect(first.slice(0, diffAt)).toContain('M5V');
    expect(first.indexOf('"contents"')).toBeGreaterThan(first.indexOf('"systemInstruction"'));
    expect(first.indexOf('\\"step\\"')).toBeGreaterThan(first.indexOf('\\"facts\\"'));
  });

  it('sends family context with the transcript ahead of the clock and question', async () => {
    const recorded = JSON.stringify({
      parentName: 'Sam',
      memoryBrief: {
        status: 'ok',
        text: 'memory_brief status=ok',
        asOf: '2026-12-22T17:10:00.000Z',
        digestFreshness: 'fresh',
      },
      transcript: [{ role: 'user', content: 'Any swim this weekend?' }],
      question: 'Any swim this weekend?',
      nowIso: '2026-12-22T17:10:00.000Z',
    });
    const body = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 50,
      messages: [{ role: 'user', content: recorded }],
    })) as Loose;
    const sent = body.contents[0].parts[0].text as string;
    expect(sent).not.toBe(recorded);
    expect(sent.indexOf('"transcript"')).toBeLessThan(sent.indexOf('"memoryBrief"'));
    expect(sent.indexOf('"memoryBrief"')).toBeLessThan(sent.indexOf('"nowIso"'));
    expect(sent.indexOf('"nowIso"')).toBeLessThan(sent.indexOf('"question"'));
    expect(JSON.parse(sent)).toEqual(JSON.parse(recorded));
  });

  it('sends intake context with recentTurns ahead of parentWords', async () => {
    const recorded = JSON.stringify({
      step: 'help',
      parentWords: 'what can you do?',
      recentTurns: [{ role: 'hale', body: 'Hi, I am Hale.' }],
      facts: {
        scheduled: [],
        today: { date: '2026-12-22', label: 'Tuesday' },
      },
    });
    const body = (await geminiRequestBody({
      model: 'gemini-4-hydrogen',
      max_tokens: 50,
      messages: [{ role: 'user', content: recorded }],
    })) as Loose;
    const sent = body.contents[0].parts[0].text as string;
    expect(sent.indexOf('"facts"')).toBeLessThan(sent.indexOf('"step"'));
    expect(sent.indexOf('"recentTurns"')).toBeLessThan(sent.indexOf('"parentWords"'));
    expect(sent.indexOf('"scheduled"')).toBeLessThan(sent.indexOf('"today"'));
    expect(JSON.parse(sent)).toEqual(JSON.parse(recorded));
  });

  it('maps a 429 to the SDK RateLimitError after its retry', async () => {
    const { calls, impl } = fakeFetch(() => json({ error: { message: 'quota' } }, 429));
    const client = createGeminiClient({ apiKey: 'k', fetch: impl, maxRetries: 1 });
    await expect(
      client.messages.create({
        model: 'gemini-4-hydrogen',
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
      model: 'gemini-4-hydrogen',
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
  it('fails a Bedrock server-tool call over to Gemini, search included', async () => {
    resetProviderCircuits();
    const { calls, impl } = fakeFetch((call) => {
      if (call.url.includes('bedrock')) {
        return json({ message: 'should not be fetched' }, 500);
      }
      return json({
        candidates: [{ content: { parts: [{ text: 'found one' }] }, finishReason: 'STOP' }],
      });
    });
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      maxRetries: 0,
      fetch: impl,
      log: () => {},
      env: {
        GEMINI_API_KEY: 'AQ.test',
        MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-haiku-4-5',
        MODEL_FALLBACK_PARENT_REPLY: 'gemini:gemini-4-hydrogen',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      },
    });
    const message = (await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 50,
      tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      messages: [{ role: 'user', content: 'find' }],
    })) as Anthropic.Message;
    expect(message.content.at(-1)).toMatchObject({ type: 'text', text: 'found one' });
    expect(calls.some((call) => call.url.includes('gemini-4-hydrogen:generateContent'))).toBe(true);
    expect(bodyOf(calls.find((call) => call.url.includes('generativelanguage'))).tools).toEqual([
      { google_search: {} },
    ]);
  });
});

describe('retired Gemini ids', () => {
  it('serves every retired id on gemini-4-hydrogen and leaves Gemini 4 ids alone', () => {
    for (const id of RETIRED_GEMINI_MODELS) expect(liveGeminiModel(id)).toBe('gemini-4-hydrogen');
    expect(liveGeminiModel('gemini-4-neon')).toBe('gemini-4-neon');
    expect(liveGeminiModel('gemini-4-carbon')).toBe('gemini-4-carbon');
  });

  it('never calls a retired id, whether the route or the request names it', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | { url: string }) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return json({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      });
    }) as typeof fetch;
    const pinned = createGeminiClient({
      apiKey: 'k',
      model: 'gemini-3.8-flash',
      fetch: fetchImpl,
    });
    await pinned.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const asked = createGeminiClient({ apiKey: 'k', fetch: fetchImpl });
    await asked.messages.create({
      model: 'gemini-3.5-flash-lite',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(url).toContain('gemini-4-hydrogen:generateContent');
      expect(url).not.toMatch(/flash/);
    }
  });
});

describe('Gemini attempt budget', () => {
  it('respects the caller budget, and an env cap only when one is set', async () => {
    expect(geminiAttemptCapMs({})).toBeNull();
    expect(geminiAttemptTimeoutMs(30_000, {})).toBe(30_000);
    expect(geminiAttemptTimeoutMs(5_000, {})).toBe(5_000);
    expect(geminiAttemptCapMs({ GEMINI_ATTEMPT_CAP_MS: '8000' })).toBe(8_000);
    expect(
      geminiAttemptCapMs(
        { GEMINI_ATTEMPT_CAP_MS: '8000', GEMINI_ATTEMPT_CAP_MS_PARENT_REPLY: '12000' },
        'parent_reply',
      ),
    ).toBe(12_000);
    expect(geminiAttemptTimeoutMs(30_000, { GEMINI_ATTEMPT_CAP_MS: '8000' })).toBe(8_000);

    const seen: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      seen.push(ms);
      return realTimeout(ms);
    });
    // The attempt timeout is the budget still left. Freeze the clock so a slow
    // runner cannot shave milliseconds off the caller budget this test asserts.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const fetchImpl = (async () =>
      json({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      })) as typeof fetch;
    const params = {
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    try {
      await createGeminiClient({
        apiKey: 'k',
        timeout: 30_000,
        fetch: fetchImpl,
        env: {},
      }).messages.create(params);
      await createGeminiClient({
        apiKey: 'k',
        timeout: 5_000,
        fetch: fetchImpl,
        env: {},
      }).messages.create(params);
      await createGeminiClient({
        apiKey: 'k',
        timeout: 30_000,
        fetch: fetchImpl,
        env: { GEMINI_ATTEMPT_CAP_MS: '8000' },
      }).messages.create(params);
    } finally {
      spy.mockRestore();
      clock.mockRestore();
    }
    expect(seen).toEqual([30_000, 5_000, 8_000]);
  });

  it('keeps the Prod retry backoff jittered and skips that sleep under the test runner', () => {
    expect(geminiRetrySleepMs({}, () => 0)).toBeGreaterThanOrEqual(80);
    expect(geminiRetrySleepMs({}, () => 0)).toBeLessThanOrEqual(250);
    expect(geminiRetrySleepMs({ NODE_ENV: 'production' }, () => 1)).toBe(250);
    expect(geminiRetrySleepMs({ VITEST: 'true' })).toBe(0);
    expect(geminiRetrySleepMs({ NODE_ENV: 'test' })).toBe(0);
  });

  it('retries a 529 before the error leaves the Gemini client', async () => {
    let n = 0;
    const { calls, impl } = fakeFetch(() => {
      n += 1;
      return n === 1
        ? json({ error: { message: 'overloaded' } }, 529)
        : json({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          });
    });
    const client = createGeminiClient({
      apiKey: 'k',
      fetch: impl,
      timeout: 30_000,
      maxRetries: 1,
      env: {},
    });
    await expect(
      client.messages.create({
        model: 'gemini-4-hydrogen',
        max_tokens: 8,
        messages: [{ role: 'user' as const, content: 'hi' }],
      }),
    ).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }],
    });
    expect(calls).toHaveLength(2);
  });

  it('retries a 503 once when budget remains, and does not retry a caller abort', async () => {
    let n = 0;
    const { calls, impl } = fakeFetch(() => {
      n += 1;
      return n === 1
        ? json({ error: { message: 'unavailable' } }, 503)
        : json({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          });
    });
    const client = createGeminiClient({
      apiKey: 'k',
      fetch: impl,
      timeout: 30_000,
      maxRetries: 1,
      env: {},
    });
    const params = {
      model: 'gemini-4-hydrogen',
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const started = Date.now();
    await expect(client.messages.create(params)).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }],
    });
    expect(calls).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(200);

    const aborted = new AbortController();
    aborted.abort();
    const abortFetch = fakeFetch((call) => {
      if (call.init?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return json({ error: { message: 'unavailable' } }, 503);
    });
    const abortClient = createGeminiClient({
      apiKey: 'k',
      fetch: abortFetch.impl,
      timeout: 30_000,
      maxRetries: 1,
      env: {},
    });
    await expect(
      abortClient.messages.create(params, { signal: aborted.signal }),
    ).rejects.toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(abortFetch.calls.length).toBeLessThanOrEqual(1);
  });

  it('does not retry a timeout that spent the attempt budget', async () => {
    const { calls, impl } = fakeFetch(
      (call) =>
        new Promise((_resolve, reject) => {
          const abort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (call.init?.signal?.aborted) abort();
          else call.init?.signal?.addEventListener('abort', abort, { once: true });
        }),
    );
    const client = createGeminiClient({
      apiKey: 'k',
      fetch: impl,
      timeout: 40,
      maxRetries: 1,
      env: {},
    });
    await expect(
      client.messages.create({
        model: 'gemini-4-hydrogen',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toBeInstanceOf(Anthropic.APIConnectionTimeoutError);
    expect(calls).toHaveLength(1);
  });
});
