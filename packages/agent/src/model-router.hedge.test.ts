import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  GATEWAY_PARENT_REPLY_MODEL,
  createRoutedClient,
  hedgeDelayMs,
  resetProviderCircuits,
  withProviderFailover,
} from './model-router.mjs';

// List prices, USD per 1M tokens. Gemini 4 Hydrogen and Claude Sonnet 5.5.
// The drill injects these token counts. It does not call a paid model.
const HYDROGEN = { input: 1.5, output: 7.5 };
const SONNET = { input: 2.0, output: 10.0 };
const PRIMARY_USAGE = { input_tokens: 4000, output_tokens: 160 };
const FALLBACK_USAGE = { input_tokens: 4200, output_tokens: 140 };

function usd(
  price: { input: number; output: number },
  usage: { input_tokens: number; output_tokens: number },
) {
  return (usage.input_tokens * price.input + usage.output_tokens * price.output) / 1_000_000;
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Anthropic.APIUserAbortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Anthropic.APIUserAbortError());
      },
      { once: true },
    );
  });
}

function timeoutError() {
  const err = new Error('timed out');
  err.name = 'APIConnectionTimeoutError';
  return Object.assign(err, { status: 408 });
}

function signalOf(rest: unknown[]): AbortSignal | undefined {
  const opts = rest[0];
  if (!opts || typeof opts !== 'object' || !('signal' in opts)) return undefined;
  const signal = (opts as { signal?: unknown }).signal;
  return signal instanceof AbortSignal ? signal : undefined;
}

function fakeCreate(args: {
  label: string;
  ms: number;
  fail?: boolean;
  usage: { input_tokens: number; output_tokens: number };
}) {
  const state = { started: false, completed: false, aborted: false };
  return {
    state,
    client: {
      messages: {
        async create(_params: unknown, ...rest: unknown[]) {
          state.started = true;
          try {
            await delay(args.ms, signalOf(rest));
          } catch (err) {
            state.aborted = true;
            throw err;
          }
          if (args.fail) throw timeoutError();
          state.completed = true;
          return { text: args.label, usage: args.usage };
        },
      },
    },
  };
}

function percentile(sorted: number[], q: number) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index] ?? 0;
}

describe('parent-reply hedge', () => {
  it('stays off unless the flag is exactly true and the delay is a positive integer', () => {
    expect(hedgeDelayMs({ taskClass: 'parent_reply', env: {} })).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'true' },
      }),
    ).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'true ', MODEL_HEDGE_MS_PARENT_REPLY: '800' },
      }),
    ).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'true\n', MODEL_HEDGE_MS_PARENT_REPLY: '800' },
      }),
    ).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'TRUE', MODEL_HEDGE_MS_PARENT_REPLY: '800' },
      }),
    ).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'background_classify_extract',
        env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: '800' },
      }),
    ).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: '0' },
      }),
    ).toBeNull();
    expect(
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: '800' },
      }),
    ).toBe(800);
    expect(() =>
      hedgeDelayMs({
        taskClass: 'parent_reply',
        env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: 'soon' },
      }),
    ).toThrow(/MODEL_HEDGE_MS_PARENT_REPLY/);
  });

  it('does not start the fallback when the primary answers inside the delay', async () => {
    const primary = fakeCreate({ label: 'primary-reply', ms: 10, usage: PRIMARY_USAGE });
    const fallback = fakeCreate({ label: 'fallback-reply', ms: 10, usage: FALLBACK_USAGE });
    const wrapped = withProviderFailover(primary.client, {
      taskClass: 'parent_reply',
      from: 'gemini',
      fallback: { provider: 'gateway', model: GATEWAY_PARENT_REPLY_MODEL },
      env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: '80' },
      buildFallback: () => fallback.client,
    });
    const result = (await wrapped.messages.create({
      model: 'gemini-4-hydrogen',
      max_tokens: 8,
      messages: [],
    })) as { text: string };
    expect(result.text).toBe('primary-reply');
    expect(fallback.state.started).toBe(false);
  });

  it('returns one reply when the hedge fires, and aborts the loser', async () => {
    const primary = fakeCreate({ label: 'primary-reply', ms: 200, usage: PRIMARY_USAGE });
    const fallback = fakeCreate({ label: 'fallback-reply', ms: 20, usage: FALLBACK_USAGE });
    const wrapped = withProviderFailover(primary.client, {
      taskClass: 'parent_reply',
      from: 'gemini',
      fallback: { provider: 'gateway', model: GATEWAY_PARENT_REPLY_MODEL },
      env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: '30' },
      buildFallback: () => fallback.client,
    });
    const result = (await wrapped.messages.create({
      model: 'gemini-4-hydrogen',
      max_tokens: 8,
      messages: [],
    })) as { text: string };
    expect(result.text).toBe('fallback-reply');
    expect(primary.state.started).toBe(true);
    expect(primary.state.aborted).toBe(true);
    expect(primary.state.completed).toBe(false);
    expect(fallback.state.completed).toBe(true);
  });

  it('keeps a streamed parent reply to the first content and drops the other', async () => {
    const seen: string[] = [];
    const primaryAbort = { aborted: false };
    const wrapped = withProviderFailover(
      {
        messages: {
          create() {
            return Promise.reject(new Error('stream test'));
          },
          stream(_params: unknown, ...rest: unknown[]) {
            const signal = signalOf(rest);
            signal?.addEventListener('abort', () => {
              primaryAbort.aborted = true;
            });
            const iterator = (async function* () {
              await delay(200, signal);
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'primary-reply' },
              };
            })();
            return {
              abort() {
                primaryAbort.aborted = true;
              },
              [Symbol.asyncIterator]() {
                return iterator;
              },
              async finalMessage() {
                return { content: [{ type: 'text', text: 'primary-reply' }] };
              },
            };
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'gemini',
        fallback: { provider: 'gateway', model: GATEWAY_PARENT_REPLY_MODEL },
        env: { MODEL_HEDGE_ENABLED: 'true', MODEL_HEDGE_MS_PARENT_REPLY: '30' },
        buildFallback: () => ({
          messages: {
            create() {
              return Promise.reject(new Error('stream test'));
            },
            stream() {
              const iterator = (async function* () {
                await delay(15);
                yield {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'fallback-reply' },
                };
              })();
              return {
                [Symbol.asyncIterator]() {
                  return iterator;
                },
                async finalMessage() {
                  return { content: [{ type: 'text', text: 'fallback-reply' }] };
                },
              };
            },
          },
        }),
      },
    );
    const stream = wrapped.messages.stream({
      model: 'gemini-4-hydrogen',
      max_tokens: 8,
      messages: [],
    });
    for await (const event of stream) {
      const block = event as { type?: string; delta?: { type?: string; text?: string } };
      if (
        block.type === 'content_block_delta' &&
        block.delta?.type === 'text_delta' &&
        block.delta.text
      ) {
        seen.push(block.delta.text);
      }
    }
    await stream.finalMessage();
    expect(seen).toEqual(['fallback-reply']);
    expect(primaryAbort.aborted).toBe(true);
  });

  it('appends the short-bubble skill only on the gateway sonnet parent reply', async () => {
    const bodies: Array<{ model?: string; system?: unknown }> = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      maxRetries: 0,
      env: {
        MODEL_ROUTE_PARENT_REPLY: `gateway:${GATEWAY_PARENT_REPLY_MODEL}`,
        AI_GATEWAY_API_KEY: 'gw-test',
      },
      fetch: (async (_url: string, init?: { body?: string }) => {
        bodies.push(JSON.parse(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            id: 'msg',
            type: 'message',
            role: 'assistant',
            model: GATEWAY_PARENT_REPLY_MODEL,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-sonnet-5-5',
      max_tokens: 8,
      system: [{ type: 'text', text: 'Be brief.' }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    const system = JSON.stringify(bodies[0]?.system);
    expect(bodies[0]?.model).toBe(GATEWAY_PARENT_REPLY_MODEL);
    expect(system).toContain('Be brief.');
    expect(system).toContain('Hard formatting limit');
    expect(system).toContain('80 characters or fewer');
  });
});

describe('parent-reply hedge fault drill', () => {
  it('measures fire rate, winner split, first-bubble latency, and a single reply', async () => {
    const hedgeMs = 40;
    const trials = 40;
    type Sample = { kind: 'fast' | 'slow' | 'fail'; primaryMs: number; fallbackMs: number };
    const samples: Sample[] = [];
    for (let i = 0; i < trials; i += 1) {
      const band = i % 4;
      if (band === 0) samples.push({ kind: 'fast', primaryMs: 10, fallbackMs: 30 });
      else if (band === 1) samples.push({ kind: 'slow', primaryMs: 80, fallbackMs: 70 });
      else samples.push({ kind: 'fail', primaryMs: 250, fallbackMs: 30 });
    }

    async function run(hedge: boolean) {
      const rows = [];
      let doubleReplies = 0;
      for (const sample of samples) {
        const primary = fakeCreate({
          label: 'primary-reply',
          ms: sample.primaryMs,
          fail: sample.kind === 'fail',
          usage: PRIMARY_USAGE,
        });
        const fallback = fakeCreate({
          label: 'fallback-reply',
          ms: sample.fallbackMs,
          usage: FALLBACK_USAGE,
        });
        const logs: string[] = [];
        const wrapped = withProviderFailover(primary.client, {
          taskClass: 'parent_reply',
          from: 'gemini',
          fallback: { provider: 'gateway', model: GATEWAY_PARENT_REPLY_MODEL },
          env: hedge
            ? {
                MODEL_HEDGE_ENABLED: 'true',
                MODEL_HEDGE_MS_PARENT_REPLY: String(hedgeMs),
                MODEL_CIRCUIT_FAILURES: '100',
              }
            : { MODEL_CIRCUIT_FAILURES: '100' },
          log: (line: string) => logs.push(line),
          buildFallback: () => fallback.client,
        });
        const started = Date.now();
        const result = (await wrapped.messages.create({
          model: 'gemini-4-hydrogen',
          max_tokens: 8,
          messages: [],
        })) as { text?: string };
        const text = String(result.text ?? '');
        if (text.includes('primary-reply') && text.includes('fallback-reply')) doubleReplies += 1;
        const hedgeLog = logs
          .map((line) => JSON.parse(line) as { event?: string; fired?: boolean })
          .filter((line) => line.event === 'model_route_hedge')
          .at(-1);
        const fired = hedgeLog?.fired === true;
        const primaryCost = usd(HYDROGEN, {
          input_tokens: primary.state.started ? PRIMARY_USAGE.input_tokens : 0,
          output_tokens: primary.state.completed ? PRIMARY_USAGE.output_tokens : 0,
        });
        const fallbackCost = fallback.state.started
          ? usd(SONNET, {
              input_tokens: FALLBACK_USAGE.input_tokens,
              output_tokens: fallback.state.completed ? FALLBACK_USAGE.output_tokens : 0,
            })
          : 0;
        rows.push({
          ms: Date.now() - started,
          fired,
          winner: text === 'fallback-reply' ? 'fallback' : 'primary',
          hedgedCost: fired ? primaryCost + fallbackCost : 0,
          callerReplies: 1,
        });
      }
      return { rows, doubleReplies };
    }

    resetProviderCircuits();
    const off = await run(false);
    resetProviderCircuits();
    const on = await run(true);
    const summarize = (rows: typeof off.rows) => {
      const times = rows.map((row) => row.ms).sort((a, b) => a - b);
      const fired = rows.filter((row) => row.fired);
      return {
        trials: rows.length,
        fireRate: fired.length / rows.length,
        winnerPrimary: fired.filter((row) => row.winner === 'primary').length,
        winnerFallback: fired.filter((row) => row.winner === 'fallback').length,
        p50: percentile(times, 0.5),
        p90: percentile(times, 0.9),
        hedgedSliceUsd: Number(fired.reduce((sum, row) => sum + row.hedgedCost, 0).toFixed(6)),
      };
    };
    const offStats = summarize(off.rows);
    const onStats = summarize(on.rows);
    const report = {
      hedgeMs,
      off: offStats,
      on: onStats,
      doubleReplies: off.doubleReplies + on.doubleReplies,
    };
    console.info(`HEDGE_DRILL ${JSON.stringify(report)}`);
    expect(report.doubleReplies).toBe(0);
    expect(offStats.fireRate).toBe(0);
    expect(onStats.fireRate).toBeGreaterThan(0.5);
    expect(onStats.winnerPrimary).toBeGreaterThan(0);
    expect(onStats.winnerFallback).toBeGreaterThan(0);
    expect(onStats.p90).toBeLessThan(offStats.p90);
    expect(onStats.hedgedSliceUsd).toBeGreaterThan(0);
  }, 60_000);
});
