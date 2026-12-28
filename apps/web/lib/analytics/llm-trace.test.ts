import { createHmac } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { PostHog } from 'posthog-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetCanaryFamilyCacheForTests, setCanaryFamilyLookupForTests } from './canary-tag';
import {
  buildGenerationProperties,
  llmFamilyContext,
  servedCallsThisTurn,
  traceAnthropic,
  withLlmContext,
} from './llm-trace';
import { resetPosthogClientsForTests } from './posthog-node';

const observeAnthropicCall = vi.hoisted(() => vi.fn());
vi.mock('../monitoring/anthropic-credit', () => ({
  observeAnthropicCall: (...args: unknown[]) => observeAnthropicCall(...args),
}));

/**
 * LLM tracing. Default is privacy mode (no prompt/completion on the wire). Content
 * capture is a separate flag and redacts PII before send.
 */

const PROMPT_MARKER = 'prompt-marker-7f3a';
const REPLY_MARKER = 'reply-marker-91bc';
const EMAIL_MARKER = 'parent@example.com';

function fakeAnthropic() {
  const create = vi.fn(async (_params: unknown) => ({
    id: 'msg_1',
    model: 'claude-x',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: REPLY_MARKER }],
    usage: { input_tokens: 12, output_tokens: 34 },
  }));
  const finalMessage = vi.fn(async () => ({
    model: 'claude-x',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: REPLY_MARKER }],
    usage: { input_tokens: 5, output_tokens: 6 },
  }));
  const stream = vi.fn((_params: unknown) => ({ finalMessage }));
  return { messages: { create, stream }, other: 'kept' };
}

function fakePosthog() {
  const capture = vi.fn();
  return {
    client: { capture, flush: vi.fn(async () => {}) } as unknown as PostHog,
    capture,
  };
}

const params = {
  model: 'claude-x',
  max_tokens: 10,
  system: PROMPT_MARKER,
  messages: [{ role: 'user', content: PROMPT_MARKER }],
};

afterEach(() => {
  vi.unstubAllEnvs();
  resetPosthogClientsForTests();
  resetCanaryFamilyCacheForTests();
  observeAnthropicCall.mockClear();
});

describe('inert without POSTHOG_PROJECT_API_KEY', () => {
  it('captures and observes nothing, and hands back what the client answers', async () => {
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', '');
    resetPosthogClientsForTests();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // Loaded again: the suite's setup read the module before the observer was replaced.
    vi.resetModules();
    const { traceAnthropic: trace } = await import('./llm-trace');
    const client = fakeAnthropic();
    const traced = trace(client);
    expect(await traced.messages.create(params as never)).toMatchObject({ id: 'msg_1' });
    expect(client.messages.create).toHaveBeenCalledWith(params);
    expect(traced.other).toBe('kept');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(observeAnthropicCall).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

/** VIL-829. Every caller's own line said `err: 'Error'`, whatever the provider answered. */
describe('a call that fails says why', () => {
  const refused = (status: number, type: string) =>
    Anthropic.APIError.generate(
      status,
      { type: 'error', error: { type, message: `${PROMPT_MARKER} ${EMAIL_MARKER} sk-ant-x` } },
      undefined,
      { 'request-id': 'req_011CSabc' },
    );
  const failed = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it.each([
    ['without PostHog', null],
    ['with PostHog', fakePosthog().client],
  ])(
    '%s, once, with the stage it was made in, and throws what it threw',
    async (_name, posthog) => {
      const line = failed();
      const client = fakeAnthropic();
      const err = refused(400, 'invalid_request_error');
      client.messages.create.mockRejectedValueOnce(err);
      const traced = traceAnthropic(client, { stage: 'opt_out_read' as never }, posthog);
      await expect(traced.messages.create(params as never)).rejects.toBe(err);
      expect(line.mock.calls).toEqual([
        [
          {
            stage: 'opt_out_read',
            model: 'claude-x',
            error: 'BadRequestError',
            status: 400,
            type: 'invalid_request_error',
            requestId: 'req_011CSabc',
          },
          'model call failed',
        ],
      ]);
      expect(JSON.stringify(line.mock.calls)).not.toMatch(/marker|example\.com|sk-ant/);
      line.mockRestore();
    },
  );

  it('for a stream too', async () => {
    const line = failed();
    const client = fakeAnthropic();
    client.messages.stream.mockReturnValueOnce({
      finalMessage: vi.fn(async () => {
        throw refused(529, 'overloaded_error');
      }),
    });
    const stream = traceAnthropic(client, {}, null).messages.stream(params as never) as {
      finalMessage: () => Promise<unknown>;
    };
    await expect(stream.finalMessage()).rejects.toThrow();
    await vi.waitFor(() => expect(line).toHaveBeenCalledTimes(1));
    expect(line.mock.calls[0]?.[0]).toMatchObject({
      stage: null,
      error: 'InternalServerError',
      status: 529,
      type: 'overloaded_error',
    });
    line.mockRestore();
  });

  it('and one that is answered says nothing', async () => {
    const line = failed();
    const traced = traceAnthropic(fakeAnthropic(), {}, null);
    await traced.messages.create(params as never);
    await (
      traced.messages.stream(params as never) as { finalMessage: () => Promise<unknown> }
    ).finalMessage();
    expect(line).not.toHaveBeenCalled();
    line.mockRestore();
  });
});

describe('prepaid credit observer', () => {
  async function loadTrace() {
    vi.resetModules();
    return import('./llm-trace');
  }

  it('records usage on a successful call when PostHog is tracing', async () => {
    const { traceAnthropic: trace } = await loadTrace();
    const ph = fakePosthog();
    const traced = trace(fakeAnthropic(), {}, ph.client);
    await traced.messages.create(params as never);
    await vi.waitFor(() => expect(observeAnthropicCall).toHaveBeenCalledTimes(1));
    expect(observeAnthropicCall).toHaveBeenCalledWith({
      model: 'claude-x',
      usage: { input_tokens: 12, output_tokens: 34 },
    });
  });

  it('pages a billing error through the observer and still throws', async () => {
    const { traceAnthropic: trace } = await loadTrace();
    const client = fakeAnthropic();
    const failure = Object.assign(new Error('upstream'), {
      status: 400,
      error: {
        error: { type: 'invalid_request_error', message: 'Your credit balance is too low.' },
      },
    });
    client.messages.create.mockRejectedValueOnce(failure);
    const ph = fakePosthog();
    const traced = trace(client, {}, ph.client);
    await expect(traced.messages.create(params as never)).rejects.toBe(failure);
    await vi.waitFor(() => expect(observeAnthropicCall).toHaveBeenCalledTimes(1));
    expect(observeAnthropicCall).toHaveBeenCalledWith({ model: 'claude-x', error: failure });
  });

  it('wraps without PostHog when the credit flag is exactly true', async () => {
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', '');
    vi.stubEnv('ANTHROPIC_CREDIT_ALERT_ENABLED', 'true');
    resetPosthogClientsForTests();
    const { traceAnthropic: trace } = await loadTrace();
    const client = fakeAnthropic();
    const traced = trace(client);
    expect(traced).not.toBe(client);
    await traced.messages.create(params as never);
    await vi.waitFor(() => expect(observeAnthropicCall).toHaveBeenCalledTimes(1));
  });
});

describe('with a key: one $ai_generation per call, privacy mode by default', () => {
  it('reports model, tokens, latency, stage — and never the prompt or the completion', async () => {
    const client = fakeAnthropic();
    const ph = fakePosthog();
    const traced = traceAnthropic(client, { stage: 'coach' }, ph.client);
    const res = await traced.messages.create(params as never);
    expect((res as { id: string }).id).toBe('msg_1');
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as {
      event: string;
      distinctId: string;
      properties: Record<string, unknown>;
    };
    expect(sent.event).toBe('$ai_generation');
    expect(sent.distinctId).toBe('system');
    expect(sent.properties).toMatchObject({
      $ai_provider: 'anthropic',
      $ai_model: 'claude-x',
      $ai_input_tokens: 12,
      $ai_output_tokens: 34,
      $ai_is_error: false,
      hale_stage: 'coach',
      privacy_mode: true,
      env: 'preview',
    });
    expect(typeof sent.properties.$ai_span_id).toBe('string');
    expect(sent.properties).not.toHaveProperty('$ai_input');
    expect(sent.properties).not.toHaveProperty('$ai_output_choices');
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain(PROMPT_MARKER);
    expect(wire).not.toContain(REPLY_MARKER);
  });

  it('names the routed provider when the request still carries the lane id', async () => {
    const served = Symbol.for('hale.servedRoute');
    const failure = Object.assign(new Error('timeout'), { name: 'APIConnectionTimeoutError' });
    Object.defineProperty(failure, served, {
      value: { provider: 'gemini', model: 'gemini-3.8-flash' },
    });
    const create = vi.fn(async (_params: unknown) => {
      throw failure;
    });
    const ph = fakePosthog();
    const traced = traceAnthropic({ messages: { create } }, { stage: 'claim_read' }, ph.client);
    await expect(
      traced.messages.create({ ...params, model: 'claude-haiku-5-5' } as never),
    ).rejects.toBe(failure);
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as { properties: Record<string, unknown> };
    expect(sent.properties).toMatchObject({
      $ai_provider: 'gemini',
      $ai_model: 'gemini-3.8-flash',
      $ai_is_error: true,
      hale_stage: 'claim_read',
    });
  });

  it('records the stamped provider on the turn, after the call returns', async () => {
    const served = Symbol.for('hale.servedRoute');
    const create = vi.fn(async (_params: unknown) => {
      const message = {
        model: 'gemini-4-hydrogen',
        content: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      Object.defineProperty(message, served, {
        value: { provider: 'gemini', model: 'gemini-4-hydrogen' },
      });
      return message;
    });
    const traced = traceAnthropic({ messages: { create } }, { stage: 'coach' }, null);
    await withLlmContext({ stage: 'coach' }, async () => {
      await traced.messages.create(params as never);
      expect(servedCallsThisTurn()).toEqual([
        expect.objectContaining({
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          outcome: 'ok',
        }),
      ]);
    });
  });

  it('records latency and the failover outcome of each coach call', async () => {
    const served = Symbol.for('hale.servedRoute');
    let calls = 0;
    const create = vi.fn(async (_params: unknown) => {
      calls += 1;
      if (calls === 1) {
        const failure = Object.assign(new Error('timed out'), {
          name: 'APIConnectionTimeoutError',
        });
        Object.defineProperty(failure, served, {
          value: { provider: 'gemini', model: 'gemini-4-hydrogen' },
        });
        throw failure;
      }
      const message = {
        model: 'us.anthropic.claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
        usage: { input_tokens: 1, output_tokens: 8 },
      };
      Object.defineProperty(message, served, {
        value: { provider: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6' },
      });
      return message;
    });
    const traced = traceAnthropic({ messages: { create } }, { stage: 'coach' }, null);
    await withLlmContext({ stage: 'coach' }, async () => {
      await expect(traced.messages.create(params as never)).rejects.toThrow(/timed out/);
      await traced.messages.create(params as never);
      const recorded = servedCallsThisTurn() as Array<{
        provider: string;
        model: string;
        latencyMs?: number;
        outcome?: string;
      }>;
      expect(recorded).toHaveLength(2);
      expect(recorded[0]).toMatchObject({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        outcome: 'failed',
      });
      expect(recorded[1]).toMatchObject({
        provider: 'bedrock',
        model: 'us.anthropic.claude-sonnet-4-6',
        outcome: 'failover',
      });
      expect(recorded[0]?.latencyMs).toEqual(expect.any(Number));
      expect(recorded[1]?.latencyMs).toEqual(expect.any(Number));
    });
  });

  it('keeps the failover reason on the served call', async () => {
    const served = Symbol.for('hale.servedRoute');
    const create = vi.fn(async (_params: unknown) => {
      const message = {
        model: 'us.anthropic.claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
        usage: { input_tokens: 1, output_tokens: 8 },
      };
      Object.defineProperty(message, served, {
        value: {
          provider: 'bedrock',
          model: 'us.anthropic.claude-sonnet-4-6',
          outcome: 'failover',
          httpStatus: 503,
          errorKind: 'InternalServerError',
          timeoutReason: null,
          geminiRetry: true,
        },
      });
      return message;
    });
    const traced = traceAnthropic({ messages: { create } }, { stage: 'coach' }, null);
    await withLlmContext({ stage: 'coach' }, async () => {
      await traced.messages.create(params as never);
      expect(servedCallsThisTurn().at(-1)).toMatchObject({
        provider: 'bedrock',
        outcome: 'failover',
        httpStatus: 503,
        errorKind: 'InternalServerError',
        timeoutReason: null,
        geminiRetry: true,
      });
    });
  });

  it('takes distinct id, trace id and stage from the surrounding context', async () => {
    const ph = fakePosthog();
    const traced = traceAnthropic(fakeAnthropic(), {}, ph.client);
    await withLlmContext(
      { distinctId: 'fam_hash_1', traceId: 'run-1', stage: 'reviewer', channel: 'sms' },
      () => traced.messages.create(params as never),
    );
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as {
      distinctId: string;
      properties: Record<string, unknown>;
    };
    expect(sent.distinctId).toBe('fam_hash_1');
    expect(sent.properties).toMatchObject({
      $ai_trace_id: 'run-1',
      hale_stage: 'reviewer',
      channel: 'sms',
    });
  });

  it('traces messages.stream through finalMessage', async () => {
    const ph = fakePosthog();
    const traced = traceAnthropic(fakeAnthropic(), { stage: 'discovery' }, ph.client);
    await (
      traced.messages.stream(params as never) as { finalMessage: () => Promise<unknown> }
    ).finalMessage();
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as { properties: Record<string, unknown> };
    expect(sent.properties).toMatchObject({ $ai_input_tokens: 5, hale_stage: 'discovery' });
    expect(JSON.stringify(sent)).not.toContain(REPLY_MARKER);
  });

  it('reports a failed call by class and status only, and still throws to the caller', async () => {
    const client = fakeAnthropic();
    const failure = Object.assign(new Error(`upstream echoed ${PROMPT_MARKER}`), {
      name: 'RateLimitError',
      status: 429,
    });
    client.messages.create.mockRejectedValueOnce(failure);
    const ph = fakePosthog();
    const traced = traceAnthropic(client, {}, ph.client);
    await expect(traced.messages.create(params as never)).rejects.toBe(failure);
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as { properties: Record<string, unknown> };
    expect(sent.properties).toMatchObject({
      $ai_is_error: true,
      $ai_error: 'RateLimitError',
      $ai_http_status: 429,
      hale_stage: 'unattributed',
    });
    expect(JSON.stringify(sent)).not.toContain(PROMPT_MARKER);
  });

  it('stamps canary from the probe family and not from the prompt', async () => {
    vi.stubEnv('POSTHOG_ID_SALT', 's');
    setCanaryFamilyLookupForTests((id) => id === 'probe-family');
    const ph = fakePosthog();
    const traced = traceAnthropic(fakeAnthropic(), {}, ph.client);
    await withLlmContext({ ...llmFamilyContext('probe-family'), stage: 'coach' }, () =>
      traced.messages.create({
        model: 'claude-x',
        messages: [{ role: 'user', content: 'CANARY' }],
      } as never),
    );
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as {
      distinctId: string;
      properties: Record<string, unknown>;
    };
    expect(sent.properties.canary).toBe(true);
    expect(sent.properties.$set).toEqual({ canary: true });
    expect(JSON.stringify(sent)).not.toContain('probe-family');
    expect(JSON.stringify(sent)).not.toContain('CANARY');

    ph.capture.mockClear();
    setCanaryFamilyLookupForTests(() => false);
    await withLlmContext({ ...llmFamilyContext('real-family'), stage: 'coach' }, () =>
      traced.messages.create({
        model: 'claude-x',
        messages: [{ role: 'user', content: 'CANARY' }],
      } as never),
    );
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const real = ph.capture.mock.calls[0]?.[0] as { properties: Record<string, unknown> };
    expect(real.properties.canary).toBeUndefined();
    expect(real.properties.$set).toBeUndefined();
  });

  it('leaves every other client member alone', () => {
    const ph = fakePosthog();
    const traced = traceAnthropic(fakeAnthropic(), {}, ph.client);
    expect(traced.other).toBe('kept');
  });

  it('a PostHog capture throw does not reject the model call', async () => {
    const client = fakeAnthropic();
    const ph = {
      capture: vi.fn(() => {
        throw new Error('posthog down');
      }),
      flush: vi.fn(async () => {
        throw new Error('flush down');
      }),
    } as unknown as PostHog;
    const traced = traceAnthropic(client, { stage: 'coach' }, ph);
    await expect(traced.messages.create(params as never)).resolves.toMatchObject({ id: 'msg_1' });
  });
});

describe('content capture behind POSTHOG_LLM_CONTENT_ENABLED', () => {
  it('sends redacted prompt and completion when the flag is exactly true', async () => {
    vi.stubEnv('POSTHOG_LLM_CONTENT_ENABLED', 'true');
    const client = fakeAnthropic();
    const ph = fakePosthog();
    const traced = traceAnthropic(client, { stage: 'coach' }, ph.client);
    await traced.messages.create({
      model: 'claude-x',
      system: `Email ${EMAIL_MARKER}`,
      messages: [{ role: 'user', content: 'Call +1 (416) 555-0199 at 12 Maple Street' }],
    } as never);
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as { properties: Record<string, unknown> };
    expect(sent.properties.privacy_mode).toBe(false);
    expect(sent.properties).toHaveProperty('$ai_input');
    expect(sent.properties).toHaveProperty('$ai_output_choices');
    // Span ids are hex UUIDs: asserting against the whole capture would fail when
    // `$ai_span_id` happens to contain "416". The PII lives only in the content.
    const content = JSON.stringify({
      input: sent.properties.$ai_input,
      output: sent.properties.$ai_output_choices,
    });
    expect(content).toContain('[email]');
    expect(content).toContain('[phone]');
    expect(content).toContain('[address]');
    expect(content).not.toContain(EMAIL_MARKER);
    expect(content).not.toContain('416');
    expect(content).not.toContain('Maple');
  });

  it('omitContent keeps $ai_input off even when content capture is on', async () => {
    vi.stubEnv('POSTHOG_LLM_CONTENT_ENABLED', 'true');
    const client = fakeAnthropic();
    const ph = fakePosthog();
    const traced = traceAnthropic(client, { stage: 'notice' }, ph.client);
    const secret = 'SECRET_EMAIL_BODY_7f3a';
    await withLlmContext({ stage: 'notice', omitContent: true }, () =>
      traced.messages.create({
        model: 'claude-x',
        system: secret,
        messages: [{ role: 'user', content: secret }],
      } as never),
    );
    await vi.waitFor(() => expect(ph.capture).toHaveBeenCalledTimes(1));
    const sent = ph.capture.mock.calls[0]?.[0] as { properties: Record<string, unknown> };
    expect(sent.properties).not.toHaveProperty('$ai_input');
    expect(sent.properties).not.toHaveProperty('$ai_output_choices');
    expect(JSON.stringify(sent)).not.toContain(secret);
  });
});

describe('llmFamilyContext', () => {
  it('HMACs the distinct id and keeps the raw family id only for the probe check', () => {
    vi.stubEnv('POSTHOG_ID_SALT', 's');
    const familyId = 'fam-raw-id';
    const ctx = llmFamilyContext(familyId);
    expect(ctx.distinctId).toBe(createHmac('sha256', 's').update(familyId).digest('hex'));
    expect(ctx.distinctId).not.toContain(familyId);
    expect(ctx.familyId).toBe(familyId);
  });

  it('omits distinctId when the salt is unset and still keeps the family id', () => {
    vi.stubEnv('POSTHOG_ID_SALT', '');
    expect(llmFamilyContext('fam-raw-id')).toEqual({ familyId: 'fam-raw-id' });
  });
});

describe('buildGenerationProperties', () => {
  it('keeps content off the wire in privacy mode', () => {
    const props = buildGenerationProperties({
      ctx: { stage: 'triage' },
      model: 'm',
      latencyMs: 1500,
      usage: { input_tokens: 1, output_tokens: 2 },
    });
    expect(props.$ai_latency).toBe(1.5);
    expect(props.privacy_mode).toBe(true);
    expect(props).not.toHaveProperty('$ai_input');
    expect(props).not.toHaveProperty('$ai_output_choices');
  });

  it('reports cache hit rate from the three token fields', () => {
    const props = buildGenerationProperties({
      ctx: { stage: 'coach' },
      model: 'm',
      latencyMs: 100,
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 10,
      },
    });
    expect(props.$ai_cache_read_input_tokens).toBe(80);
    expect(props.$ai_cache_creation_input_tokens).toBe(10);
    expect(props.$ai_input_tokens).toBe(10);
    expect(props.hale_cache_hit_rate).toBe(0.8);
  });
});
