import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildGenerationProperties,
  generationRoute,
  hashLlmFamilyId,
  copyServedCall,
  servedCallFromRoute,
  servedCallsForContext,
  servedRouteOf,
  llmContentCaptureEnabled,
  llmDeployEnv,
  redactLlmPii,
  serializeAiInput,
  serializeAiOutput,
} from './llm-analytics.js';
import { SONNET_MODEL } from './model.js';

const FAMILY = '11111111-1111-4111-8111-111111111111';
const SALT = 'posthog-id-salt-test';

describe('redactLlmPii', () => {
  it('redacts email, phone, and street address, leaving the rest', () => {
    const raw = 'Call +1 (416) 555-0199 or write parent@example.com at 12 Maple Street about swim.';
    const redacted = redactLlmPii(raw);
    expect(redacted).toContain('[phone]');
    expect(redacted).toContain('[email]');
    expect(redacted).toContain('[address]');
    expect(redacted).toContain('swim');
    expect(redacted).not.toContain('416');
    expect(redacted).not.toContain('parent@example.com');
    expect(redacted).not.toContain('Maple');
  });

  // Visa's and Amex's published test numbers: nobody's card.
  it.each([
    ['a card, plain', '4242424242424242'],
    ['a card, grouped', '4242 4242 4242 4242'],
    ['an Amex with hyphens', '3782-822463-10005'],
    ['a card in full-width digits', '４２４２ ４２４２ ４２４２ ４２４２'],
    ['a card in Arabic-Indic digits', '٤٢٤٢٤٢٤٢٤٢٤٢٤٢٤٢'],
    ['a card with zero-width spaces inside', '4242\u200b4242\u200b4242\u200b4242'],
    ['a card with minus signs', '4242\u22124242\u22124242\u22124242'],
    ['a phone in full-width digits', '４１６－５５５－０１９９'],
    ['a phone in Persian digits', '۴۱۶ ۵۵۵ ۰۱۹۹'],
  ])('takes out %s, in a body, a block and a key', (_what, digits) => {
    expect(redactLlmPii(`it is ${digits} ok`)).toBe('it is [phone] ok');
    const sent = JSON.stringify(
      serializeAiInput({
        messages: [{ role: 'user', content: [{ type: 'text', text: digits, [digits]: 'saved' }] }],
      }),
    );
    expect(sent).not.toContain(digits);
    expect(sent).toContain('[phone]');
  });

  it('takes out a card that is a number, and no shorter one', () => {
    const content = [
      {
        type: 'tool_use',
        input: { card: 4242424242424242, cents: 8488, rate: 0.4242424242424242 },
      },
    ];
    expect(serializeAiInput({ messages: [{ role: 'assistant', content }] })[0]?.content).toEqual([
      { type: 'tool_use', input: { card: '[phone]', cents: 8488, rate: 0.4242424242424242 } },
    ]);
  });

  it.each(['May 2027', '10:45', '$84.88', 'R-20417', 'K7L 3N6'])('leaves %s', (text) => {
    expect(redactLlmPii(text)).toBe(text);
  });
});

describe('hashLlmFamilyId', () => {
  it('is HMAC-SHA256 of the family id and never the raw id', () => {
    const hashed = hashLlmFamilyId(FAMILY, SALT);
    expect(hashed).toBe(createHmac('sha256', SALT).update(FAMILY).digest('hex'));
    expect(hashed).not.toContain(FAMILY);
  });

  it('returns null without a salt so callers can fall back to system', () => {
    expect(hashLlmFamilyId(FAMILY, undefined)).toBeNull();
    expect(hashLlmFamilyId(FAMILY, '')).toBeNull();
  });
});

describe('flags', () => {
  it('content capture is off unless the value is exactly true', () => {
    expect(llmContentCaptureEnabled({})).toBe(false);
    expect(llmContentCaptureEnabled({ POSTHOG_LLM_CONTENT_ENABLED: '1' })).toBe(false);
    expect(llmContentCaptureEnabled({ POSTHOG_LLM_CONTENT_ENABLED: 'true' })).toBe(true);
  });

  it('maps Vercel production to prod and everything else to preview', () => {
    expect(llmDeployEnv({ VERCEL_ENV: 'production' })).toBe('prod');
    expect(llmDeployEnv({ VERCEL_ENV: 'preview' })).toBe('preview');
    expect(llmDeployEnv({})).toBe('preview');
  });
});

describe('buildGenerationProperties', () => {
  it('prices tokens, reports cache hit rate, and keeps content off by default', () => {
    const props = buildGenerationProperties({
      ctx: { stage: 'coach', env: 'prod' },
      model: SONNET_MODEL,
      latencyMs: 1500,
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 10,
      },
      spanId: 'span-1',
    });
    expect(props).toMatchObject({
      $ai_provider: 'anthropic',
      $ai_model: SONNET_MODEL,
      $ai_latency: 1.5,
      $ai_span_id: 'span-1',
      $ai_input_tokens: 10,
      $ai_output_tokens: 20,
      $ai_cache_read_input_tokens: 80,
      $ai_cache_creation_input_tokens: 10,
      hale_cache_hit_rate: 0.8,
      hale_stage: 'coach',
      env: 'prod',
      privacy_mode: true,
      $ai_cache_reporting_exclusive: true,
    });
    expect(typeof props.$ai_total_cost_usd).toBe('number');
    expect(props).not.toHaveProperty('$ai_input');
    expect(props).not.toHaveProperty('$ai_output_choices');
  });

  it('attaches redacted content only when the flag is on', () => {
    const props = buildGenerationProperties({
      ctx: { stage: 'reviewer' },
      model: SONNET_MODEL,
      latencyMs: 100,
      contentEnabled: true,
      request: {
        system: 'Write parent@example.com',
        messages: [{ role: 'user', content: 'Meet at 9 Oak Avenue' }],
      },
      response: { content: [{ type: 'text', text: 'Call +1 514-555-0100' }] },
    });
    expect(props.privacy_mode).toBe(false);
    const input = JSON.stringify(props.$ai_input);
    const output = JSON.stringify(props.$ai_output_choices);
    expect(input).toContain('[email]');
    expect(input).toContain('[address]');
    expect(input).not.toContain('parent@example.com');
    expect(output).toContain('[phone]');
    expect(output).not.toContain('514');
  });

  it('stamps canary only when the context says so, and never copies the family id', () => {
    const plain = buildGenerationProperties({
      ctx: { familyId: '6af24974-probe', stage: 'coach' },
      model: 'mystery-model',
      latencyMs: 10,
      request: { messages: [{ role: 'user', content: 'CANARY' }] },
    });
    expect(plain.canary).toBeUndefined();
    expect(JSON.stringify(plain)).not.toContain('6af24974');
    expect(JSON.stringify(plain)).not.toContain('CANARY');

    const tagged = buildGenerationProperties({
      ctx: { canary: true, familyId: '6af24974-probe', stage: 'coach' },
      model: 'mystery-model',
      latencyMs: 10,
    });
    expect(tagged.canary).toBe(true);
    expect(JSON.stringify(tagged)).not.toContain('6af24974');
  });

  it('omits cost when the model is not in the table rather than throwing', () => {
    const props = buildGenerationProperties({
      ctx: {},
      model: 'mystery-model',
      latencyMs: 10,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(props).not.toHaveProperty('$ai_total_cost_usd');
    expect(props.hale_stage).toBe('unattributed');
  });
});

describe('generationRoute', () => {
  const served = Symbol.for('hale.servedRoute');

  it('names the stamped provider, not the lane id the caller asked for', () => {
    const error = new Error('timeout');
    Object.defineProperty(error, served, {
      value: { provider: 'gemini', model: 'gemini-3.8-flash' },
    });
    expect(generationRoute(error, 'claude-haiku-5-5')).toEqual({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    });
    const props = buildGenerationProperties({
      ctx: { stage: 'claim_read' },
      ...generationRoute(error, 'claude-haiku-5-5'),
      latencyMs: 12_000,
      error,
    });
    expect(props.$ai_provider).toBe('gemini');
    expect(props.$ai_model).toBe('gemini-3.8-flash');
  });

  it('reads a Gemini model id off a successful message with no stamp', () => {
    expect(generationRoute({ model: 'gemini-3.8-flash' }, 'claude-haiku-5-5')).toEqual({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    });
  });
});

describe('servedCallsForContext', () => {
  it('gives each family its own array under one cron context', () => {
    const cron = { stage: 'memory_infer' as const, servedCalls: [] };
    const first = servedCallsForContext(cron, { familyId: 'family-a' });
    first.push({ provider: 'gemini', model: 'gemini-3.8-flash' });
    const second = servedCallsForContext(cron, { familyId: 'family-b' });
    expect(first).toEqual([{ provider: 'gemini', model: 'gemini-3.8-flash' }]);
    expect(second).toEqual([]);
    expect(cron.servedCalls).toEqual([]);
  });

  it('keeps one array for nested calls of the same family and trace', () => {
    const parent = {
      familyId: 'family-a',
      traceId: 'run-1',
      servedCalls: [{ provider: 'gemini', model: 'gemini-3.8-flash' }],
    };
    const nested = servedCallsForContext(parent, { stage: 'coach' });
    nested.push({ provider: 'bedrock', model: 'us.anthropic.claude-opus-4-6-v1' });
    expect(parent.servedCalls).toHaveLength(2);
    expect(servedCallsForContext(parent, { familyId: 'family-a', traceId: 'run-2' })).toEqual([]);
  });
});

describe('servedRouteOf', () => {
  it('keeps the failover reason stamped on the answering call', () => {
    const message = { model: 'us.anthropic.claude-sonnet-4-6' };
    Object.defineProperty(message, Symbol.for('hale.servedRoute'), {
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
    expect(servedRouteOf(message)).toEqual({
      provider: 'bedrock',
      model: 'us.anthropic.claude-sonnet-4-6',
      outcome: 'failover',
      httpStatus: 503,
      errorKind: 'InternalServerError',
      timeoutReason: null,
      geminiRetry: true,
    });
    const stamped = servedRouteOf(message);
    expect(stamped).not.toBeNull();
    if (!stamped) throw new Error('served route missing');
    expect(servedCallFromRoute(stamped, 440, 'failover')).toEqual({
      provider: 'bedrock',
      model: 'us.anthropic.claude-sonnet-4-6',
      latencyMs: 440,
      outcome: 'failover',
      httpStatus: 503,
      errorKind: 'InternalServerError',
      timeoutReason: null,
      geminiRetry: true,
    });
    expect(copyServedCall(servedCallFromRoute(stamped, 440, 'failover'))).toMatchObject({
      geminiRetry: true,
      errorKind: 'InternalServerError',
    });
  });
});

describe('serialize helpers', () => {
  it('keeps roles and redacts bodies', () => {
    expect(
      serializeAiInput({ system: 'a@b.co', messages: [{ role: 'user', content: 'hi' }] }),
    ).toEqual([
      { role: 'system', content: '[email]' },
      { role: 'user', content: 'hi' },
    ]);
    expect(serializeAiOutput({ content: 'ok' })).toEqual([{ role: 'assistant', content: 'ok' }]);
  });
});
