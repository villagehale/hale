import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import url, { pathToFileURL } from 'node:url';
import type AnthropicClient from '@anthropic-ai/sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * VIL-784. The SDK's node-fetch read every address with `url.parse`, which Node logs at
 * error level once per cold start. patches/node-fetch@2.7.0.patch reads it with `new URL`.
 * These are the requests that leave the process, so a lost patch or a lost field is red.
 */
interface Received {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

type Fetch = (address: string, init?: object) => Promise<{ status: number; url: string }>;

const load = createRequire(import.meta.url);
const parse = url.parse;
const oldParser: string[] = [];

let server: Server;
let port: number;
let received: Received[];
let Anthropic: typeof AnthropicClient;
const builds: Record<string, Fetch> = {};

const PARAMS = {
  model: 'claude-haiku-4-5',
  max_tokens: 8,
  messages: [{ role: 'user' as const, content: 'hi' }],
};
const MESSAGE = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-4-5',
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};
const STREAM: ReadonlyArray<[string, object]> = [
  ['message_start', { message: { ...MESSAGE, content: [], stop_reason: null } }],
  ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hel' } }],
  ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'lo' } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }],
  ['message_stop', {}],
];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({ method: req.method, path: req.url, headers: req.headers, body });
      if (req.url === '/moved') {
        res.writeHead(307, { location: '/v1/messages?after=move' }).end();
      } else if (/"stream": ?true/.test(body)) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [event, data] of STREAM) {
          res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
        }
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(MESSAGE));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  // node-fetch keeps the parser it finds when it is loaded, so everything is loaded again.
  url.parse = ((...args: Parameters<typeof parse>) => {
    oldParser.push(String(args[0]));
    return parse(...args);
  }) as typeof parse;
  for (const file of Object.keys(load.cache)) {
    if (/node_modules\/(@anthropic-ai\/sdk|node-fetch)\//.test(file)) delete load.cache[file];
  }
  Anthropic = load('@anthropic-ai/sdk').default;
  const sdk = createRequire(load.resolve('@anthropic-ai/sdk'));
  const esm = pathToFileURL(sdk.resolve('node-fetch').replace(/\.js$/, '.mjs'));
  builds['the required build'] = sdk('node-fetch');
  builds['the bundled build'] = (await import(/* @vite-ignore */ `${esm}?again`)).default;
});

afterAll(async () => {
  url.parse = parse;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received = [];
  oldParser.length = 0;
});

describe('the transport of the model client', () => {
  it('sends a message, and reads its answer, without url.parse', async () => {
    const client = new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${port}` });
    expect(await client.messages.create(PARAMS)).toMatchObject({ content: MESSAGE.content });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'POST', path: '/v1/messages' });
    expect(received[0]?.headers).toMatchObject({
      host: `127.0.0.1:${port}`,
      'x-api-key': 'test',
      'content-type': 'application/json',
    });
    expect(JSON.parse(received[0]?.body ?? '')).toEqual(PARAMS);
    expect(oldParser).toEqual([]);
  });

  it('streams one without it', async () => {
    const client = new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${port}/` });
    const text: string[] = [];
    const stream = client.messages.stream(PARAMS).on('text', (part) => text.push(part));
    expect(await stream.finalMessage()).toMatchObject({ content: MESSAGE.content });
    expect(text).toEqual(['hel', 'lo']);
    expect(oldParser).toEqual([]);
  });
});

describe.each(['the required build', 'the bundled build'])('node-fetch, %s', (name) => {
  const get: Fetch = (address, init) => (builds[name] as Fetch)(address, init);

  it.each([
    ['/v1/models?limit=2&after=a%20b', '/v1/models?limit=2&after=a%20b', undefined],
    ['/', '/', undefined],
    ['', '/', undefined],
    ['/a b?q=é#part', '/a%20b?q=%C3%A9', undefined],
    ['/secret', '/secret', 'user:p%40ss'],
  ])('asks for "%s" as the old parser did', async (path, expected, login) => {
    const answer = await get(`http://${login ? `${login}@` : ''}127.0.0.1:${port}${path}`);
    expect(answer.status).toBe(200);
    expect(received.map((request) => request.path)).toEqual([expected]);
    expect(received[0]?.headers.host).toBe(`127.0.0.1:${port}`);
    expect(received[0]?.headers.authorization).toBe(
      login ? `Basic ${Buffer.from('user:p@ss').toString('base64')}` : undefined,
    );
    expect(oldParser).toEqual([]);
  });

  it('follows a move, and names the address it ended at', async () => {
    const answer = await get(`http://127.0.0.1:${port}/moved`, { method: 'POST', body: 'x' });
    expect(answer.url).toBe(`http://127.0.0.1:${port}/v1/messages?after=move`);
    expect(received.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'POST', path: '/moved', body: 'x' },
      { method: 'POST', path: '/v1/messages?after=move', body: 'x' },
    ]);
    expect(oldParser).toEqual([]);
  });

  it('still refuses an address with no host, and one it cannot speak', async () => {
    await expect(get('ftp://127.0.0.1/x')).rejects.toThrow('HTTP(S) protocols');
    expect(oldParser).toEqual([]);
    // Control: what is left to the old parser is the address it refuses.
    await expect(get('/v1/messages')).rejects.toThrow('Only absolute URLs are supported');
    expect(oldParser).toEqual(['/v1/messages']);
  });
});
