import http from 'node:http';
import type { Socket } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { EventStreamCodec } from '@smithy/eventstream-codec';
import { fromUtf8, toUtf8 } from '@smithy/util-utf8';
import { beforeEach, describe, expect, it } from 'vitest';
import { createClaudeClient } from './claude-provider.mjs';
import { createRoutedClient, resetProviderCircuits } from './model-router.mjs';

// Real sockets, not a fetch double. The client still builds the Gemini, Gateway,
// and Bedrock URLs; the fetch below only moves that URL onto the local server so
// the suite stays offline and makes no paid call.

const CALL_TIMEOUT = 300;
// Far enough for a cold SDK sign, and still well under the 15s idle default and
// the 8s Bedrock request timeout the stall test leaves armed.
const CALL_MARGIN = 2_500;
const IDLE_TIMEOUT = 250;
const TEXT = 'from-gateway';

const MESSAGE = {
  id: 'msg_gateway',
  type: 'message',
  role: 'assistant',
  model: 'anthropic/claude-sonnet-5.5',
  content: [{ type: 'text', text: TEXT }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

type Mode = 'no-headers' | 'headers-only' | 'one-chunk' | 'bedrock-stall';

function bedrockStreamBytes(text: string): Uint8Array {
  const message = { ...MESSAGE, content: [{ type: 'text', text }] };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 1 },
    },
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
  return body;
}

const BEDROCK_STREAM = bedrockStreamBytes(TEXT);

function gatewaySse(text: string): string {
  const message = { ...MESSAGE, content: [{ type: 'text', text }] };
  const events: Array<[string, object]> = [
    ['message_start', { message: { ...message, content: [], stop_reason: null } }],
    ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ];
  return events
    .map(
      ([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`,
    )
    .join('');
}

function redirectFetch(port: number): typeof fetch {
  return (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    url.protocol = 'http:';
    url.hostname = '127.0.0.1';
    url.port = String(port);
    return fetch(url, init);
  };
}

function listen(
  mode: Mode,
): Promise<{ port: number; paths: string[]; close: () => Promise<void> }> {
  const paths: string[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const path = req.url ?? '';
    paths.push(path);
    req.on('error', () => {});
    res.on('error', () => {});
    if (path.includes('/v1/messages')) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        let streaming = false;
        try {
          streaming = JSON.parse(Buffer.concat(chunks).toString('utf8')).stream === true;
        } catch {
          streaming = false;
        }
        if (streaming) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'request-id': 'req_gateway',
          });
          res.end(gatewaySse(TEXT));
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'request-id': 'req_gateway',
        });
        res.end(JSON.stringify(MESSAGE));
      });
      return;
    }
    req.resume();
    const bedrock = path.includes('/model/') || path.includes('invoke');
    if (bedrock) {
      const stream = path.includes('invoke-with-response-stream');
      if (mode === 'bedrock-stall' && stream) {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.flushHeaders();
        return;
      }
      if (stream) {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.end(BEDROCK_STREAM);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(MESSAGE));
      return;
    }
    if (mode === 'no-headers' || mode === 'bedrock-stall') return;
    const stream = path.includes('streamGenerateContent');
    res.writeHead(200, {
      'content-type': stream ? 'text/event-stream' : 'application/json',
    });
    res.flushHeaders();
    if (mode === 'headers-only') return;
    if (stream) {
      const chunk = {
        candidates: [{ content: { parts: [{ text: 'planning', thought: true }] } }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      return;
    }
    res.write('{"candidates":[');
  });
  server.requestTimeout = 0;
  server.timeout = 0;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('clientError', () => {});
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('stall server has no port'));
        return;
      }
      resolve({
        port: address.port,
        paths,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function errorText(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const record = err as {
    name?: string;
    message?: string;
    cause?: unknown;
    constructor?: { name?: string };
  };
  return [record.constructor?.name, record.name, record.message, errorText(record.cause)]
    .filter(Boolean)
    .join(' ');
}

async function quiet<T>(run: () => Promise<T>): Promise<T> {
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

const ENV = {
  MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-3.8-flash',
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
  MODEL_CIRCUIT_FAILURES: '20',
};

const PARAMS = {
  model: 'claude-sonnet-5-5',
  max_tokens: 16,
  messages: [{ role: 'user' as const, content: 'hi' }],
};

beforeEach(() => {
  resetProviderCircuits();
});

describe('gemini stall fails over to Bedrock Haiku on a local server', () => {
  const cases = [
    {
      method: 'create',
      mode: 'no-headers',
      name: 'create hangs with no headers and Bedrock answers within the call timeout',
    },
    {
      method: 'create',
      mode: 'headers-only',
      name: 'create stalls after headers and Bedrock answers within the call timeout',
    },
    {
      method: 'create',
      mode: 'one-chunk',
      name: 'create stalls after one body chunk and Bedrock answers within the call timeout',
    },
    {
      method: 'stream',
      mode: 'no-headers',
      name: 'stream hangs with no headers and Bedrock answers within the call timeout',
    },
    {
      method: 'stream',
      mode: 'headers-only',
      name: 'stream stalls after headers and no Gemini event reaches the parent',
    },
    {
      method: 'stream',
      mode: 'one-chunk',
      name: 'stream stalls after one SSE chunk and no Gemini event reaches the parent',
    },
  ] as const;

  it.each(cases)(
    '$name',
    async ({ method, mode }) => {
      const server = await listen(mode);
      const logs: string[] = [];
      try {
        const client = createRoutedClient({
          taskClass: 'parent_reply',
          timeout: CALL_TIMEOUT,
          maxRetries: 1,
          env: ENV,
          fetch: redirectFetch(server.port),
          log: (line) => logs.push(line),
        });
        const started = Date.now();
        const events: Array<{ type?: string; message?: { id?: string } }> = [];
        const final = (await quiet(async () => {
          if (method === 'create') return client.messages.create(PARAMS);
          const stream = client.messages.stream(PARAMS);
          for await (const event of stream) events.push(event as { type?: string });
          return stream.finalMessage();
        })) as unknown as {
          content: Array<{ type?: string; text?: string }>;
          [key: symbol]: { provider?: string };
        };
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(CALL_TIMEOUT + CALL_TIMEOUT - 80);
        expect(elapsed).toBeLessThan(CALL_TIMEOUT + CALL_TIMEOUT + CALL_MARGIN);
        expect(final.content).toEqual([expect.objectContaining({ type: 'text', text: TEXT })]);
        expect(final[Symbol.for('hale.servedRoute')]).toMatchObject({ provider: 'bedrock' });
        const failovers = logs.filter((line) => line.includes('"event":"model_route_failover"'));
        expect(failovers).toHaveLength(1);
        expect(JSON.parse(failovers[0] ?? '{}')).toMatchObject({
          event: 'model_route_failover',
          provider: 'gemini',
          fallback: 'bedrock',
          type: 'APIConnectionTimeoutError',
        });
        const geminiHits = server.paths.filter((path) => /generatecontent/i.test(path));
        const bedrockHits = server.paths.filter(
          (path) => path.includes('/model/') || path.includes('invoke'),
        );
        expect(geminiHits).toHaveLength(2);
        expect(bedrockHits).toHaveLength(1);
        if (method === 'stream') {
          expect(JSON.stringify(events)).not.toContain('msg_gem');
          expect(events[0]?.type).toBe('message_start');
          expect(events[0]?.message?.id).toBe('msg_gateway');
        }
      } finally {
        await server.close();
      }
    },
    8_000,
  );
});

describe('bedrock stream idle timeout', () => {
  it('a Bedrock stream that stalls after headers rejects on the idle timeout', async () => {
    const server = await listen('bedrock-stall');
    try {
      const client = createClaudeClient({
        timeout: 8_000,
        streamIdleTimeout: IDLE_TIMEOUT,
        maxRetries: 0,
        fetch: redirectFetch(server.port),
        env: {
          LLM_PROVIDER: 'bedrock',
          BEDROCK_AWS_REGION: 'us-east-1',
          BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
        },
      });
      const started = Date.now();
      const stream = client.messages.stream({
        model: 'claude-haiku-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      });
      const error = await quiet(() => stream.finalMessage()).then(
        () => null,
        (err: unknown) => err,
      );
      const elapsed = Date.now() - started;
      expect(error).toBeTruthy();
      expect(elapsed).toBeGreaterThanOrEqual(IDLE_TIMEOUT - 80);
      expect(elapsed).toBeLessThan(IDLE_TIMEOUT + CALL_MARGIN);
      const blob = errorText(error);
      expect(blob.toLowerCase()).toMatch(/idle|timeout/);
    } finally {
      await server.close();
    }
  }, 8_000);
});

describe('turn abort is not a gemini failover', () => {
  it('a turn AbortSignal aborts a hung Gemini create and does not fail over', async () => {
    const server = await listen('no-headers');
    const logs: string[] = [];
    try {
      const client = createRoutedClient({
        taskClass: 'parent_reply',
        timeout: 8_000,
        maxRetries: 1,
        env: ENV,
        fetch: redirectFetch(server.port),
        log: (line) => logs.push(line),
      });
      const signal = AbortSignal.timeout(CALL_TIMEOUT);
      const started = Date.now();
      const error = await quiet(() => client.messages.create(PARAMS, { signal })).then(
        () => null,
        (err: unknown) => err,
      );
      const elapsed = Date.now() - started;
      expect(error).toBeInstanceOf(Anthropic.APIUserAbortError);
      expect(elapsed).toBeGreaterThanOrEqual(CALL_TIMEOUT - 80);
      expect(elapsed).toBeLessThan(CALL_TIMEOUT + CALL_MARGIN);
      expect(logs.some((line) => line.includes('"event":"model_route_failover"'))).toBe(false);
      expect(server.paths.some((path) => path.includes('/v1/messages'))).toBe(false);
      expect(server.paths.filter((path) => path.includes('generateContent'))).toHaveLength(1);
    } finally {
      await server.close();
    }
  }, 8_000);
});
