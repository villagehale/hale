import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createRoutedClient, prepareParentReply } from './model-router.mjs';
import { crisisLineLane } from './model.js';
import { SHORT_BUBBLE_SKILL } from './short-bubble-skill.mjs';

const ANSWER = 'Saturday swim is at 9.';
const REMINDER = 'Hard formatting limit';

const MESSAGE = {
  id: 'msg_skill',
  type: 'message',
  role: 'assistant',
  stop_reason: 'end_turn',
  stop_sequence: null,
  content: [{ type: 'text', text: ANSWER }],
  usage: { input_tokens: 3, output_tokens: 5 },
};

const KEYS = {
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('parent reply skill text', () => {
  it('matches the skill file byte for byte', () => {
    const raw = readFileSync(new URL('../skills/short-bubble.md', import.meta.url), 'utf8');
    expect(SHORT_BUBBLE_SKILL).toBe(raw);
  });

  it('builds a Bedrock parent reply without reading the skill off disk', () => {
    const source = readFileSync(new URL('./model-router.mjs', import.meta.url), 'utf8');
    expect(source).not.toMatch(/readFileSync|readFile\s*\(/);
    expect(source).not.toMatch(/fileURLToPath\(import\.meta\.url\)/);
    const params = prepareParentReply(
      { system: 'Be brief.', messages: [] },
      'parent_reply',
      'bedrock',
      'claude-sonnet-4-6',
    );
    expect(params.system).toContain('Be brief.');
    expect(params.system).toContain(REMINDER);
    expect(params.system).toContain(SHORT_BUBBLE_SKILL.trim());
  });

  it('the crisis writer route builds its prompt without a /vercel/build path', async () => {
    const bodies: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env: {
        ...KEYS,
        LLM_PROVIDER: 'bedrock',
        MODEL_ROUTE_PARENT_REPLY: `bedrock:${crisisLineLane().model}`,
      },
      fetch: (async (input: string | URL | Request, init?: { body?: unknown }) => {
        const href =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        expect(href).not.toContain('/vercel/build');
        const raw = typeof init?.body === 'string' ? init.body : '';
        bodies.push(raw);
        return json(MESSAGE);
      }) as typeof fetch,
    });
    const message = await client.messages.create({
      model: crisisLineLane().model,
      max_tokens: 32,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(message.content[0]).toMatchObject({ type: 'text', text: ANSWER });
    expect(bodies[0]).toContain(REMINDER);
    expect(bodies[0]).not.toContain('/vercel/build');
  });

  it('a Gemini 429 is answered by Bedrock', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 30_000,
      maxRetries: 1,
      env: KEYS,
      fetch: (async (input: string | URL | Request) => {
        const href =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        hosts.push(new URL(href).host);
        if (href.includes('generativelanguage.googleapis.com')) {
          return json(
            { error: { message: 'You exceeded your current quota', status: 'RESOURCE_EXHAUSTED' } },
            429,
          );
        }
        return json(MESSAGE);
      }) as typeof fetch,
    });
    const started = Date.now();
    const message = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'when is swim' }],
    });
    expect(message.content[0]).toMatchObject({ type: 'text', text: ANSWER });
    expect(hosts[0]).toBe('generativelanguage.googleapis.com');
    expect(
      hosts.filter((host) => host === 'generativelanguage.googleapis.com').length,
    ).toBeGreaterThan(1);
    expect(hosts.at(-1)).toContain('bedrock');
    expect(hosts.some((host) => host.includes('api.anthropic.com'))).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
