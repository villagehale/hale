import { type AgentClient, type RegisteredTool, type Skill, runAgent } from '@hale/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import { runTurn, turnDeadlineSignal } from '~/lib/channel/router/deadline';
import { createFastReplyClient } from './fast-reply';
import { findReplyNotJudged } from './find-reasoning-judge';
import { type ChannelCoachPorts, channelCoachRuntime } from './runtime';

/**
 * Cutover plumbing. The fetch fake times Gemini out or returns an empty spoken
 * body, then echoes a fixed Bedrock sentence. It does not judge the reply.
 */

const FAMILY = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-07-30T12:00:00.000Z');
const BEDROCK_REPLY = 'Saturday swim is at 9.';
const SONNET = 'us.anthropic.claude-sonnet-4-6';

const KEYS = {
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
  BEDROCK_FAILOVER_MODEL: SONNET,
};

const SKILL: Skill = {
  meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
  instructions: 'be terse',
};

function turn(body = 'can you find swim lessons on Saturday?'): ChannelTurn {
  return {
    familyId: FAMILY,
    parentUserId: PARENT,
    conversationId: CONVERSATION,
    body,
    now: NOW,
    standingQuestions: [],
    audience: 'direct',
  };
}

function hangingClient(): AgentClient {
  return {
    messages: {
      create: (_params: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          const fail = () => reject(new Error('slow path aborted'));
          if (options?.signal?.aborted) fail();
          else options?.signal?.addEventListener('abort', fail, { once: true });
        }),
    },
  } as unknown as AgentClient;
}

function ports(fastFetch: typeof fetch): ChannelCoachPorts {
  return {
    loadSkill: async () => SKILL,
    loadTranscript: async () => [],
    loadContext: async (input) =>
      ({
        question: input.question,
        transcript: input.transcript,
        memoryFacts: [],
        location: { city: null, province: null, country: 'Canada' },
      }) as never,
    loadChildren: async () => [],
    loadRegistrationWindows: async () => [],
    loadHealthPlace: async () => null,
    buildTools: () => [] as RegisteredTool[],
    nearbySaid: async () => null,
    guardDeps: { async writeAudit() {} },
    client: hangingClient,
    fastClient: () => createFastReplyClient({ env: KEYS, fetch: fastFetch, timeout: 200 }),
    readFindTurn: async () => ({ findTurn: true }),
    judgeFindReply: findReplyNotJudged,
    runAgent,
    recordRun: async () => undefined,
    now: () => NOW,
  };
}

function bedrockOk(): Response {
  return new Response(
    JSON.stringify({
      id: 'msg_bedrock',
      type: 'message',
      role: 'assistant',
      model: SONNET,
      content: [{ type: 'text', text: BEDROCK_REPLY }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 8 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('cutover fast reply failover', () => {
  it('sends the Bedrock reply when the cutover Gemini attempt times out', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('generativelanguage.googleapis.com')) {
        return await new Promise<Response>((_, reject) => {
          const fail = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 450);
        const fail = () => {
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init?.signal?.aborted) fail();
        else init?.signal?.addEventListener('abort', fail, { once: true });
      });
      return bedrockOk();
    }) as typeof fetch;

    const { reply } = await runTurn(turnDeadlineSignal(8_000, 400), () =>
      channelCoachRuntime(ports(fetchImpl)).respond(turn(), []),
    );

    expect(reply).toBe(BEDROCK_REPLY);
  }, 10_000);

  it('sends the Bedrock reply when failover finishes after the turn deadline', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('generativelanguage.googleapis.com')) {
        return await new Promise<Response>((_, reject) => {
          const fail = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 2_800);
        const fail = () => {
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init?.signal?.aborted) fail();
        else init?.signal?.addEventListener('abort', fail, { once: true });
      });
      return bedrockOk();
    }) as typeof fetch;

    const { reply } = await runTurn(turnDeadlineSignal(3_500, 800), () =>
      channelCoachRuntime(ports(fetchImpl)).respond(turn(), []),
    );

    expect(reply).toBe(BEDROCK_REPLY);
  }, 10_000);

  it('sends the Bedrock reply when the cutover Gemini attempt returns no spoken text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return bedrockOk();
    }) as typeof fetch;

    const { reply } = await runTurn(turnDeadlineSignal(8_000, 400), () =>
      channelCoachRuntime(ports(fetchImpl)).respond(turn(), []),
    );

    expect(reply).toBe(BEDROCK_REPLY);
  }, 10_000);

  it('does not treat a blank fast reply as a missing Gmail draft notice', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const p = ports((async () => bedrockOk()) as typeof fetch);
    p.fastClient = () => ({ messages: {} }) as never;
    p.runAgent = async (args) => {
      if (args.maxSteps !== 1) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
      return {
        answer: '',
        steps: 1,
        hitMaxSteps: false,
        truncatedRetries: 0,
        truncated: false,
        usage: {
          promptTokens: 10,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          completionTokens: 0,
        },
      };
    };

    await expect(
      runTurn(turnDeadlineSignal(5_000, 300), () => channelCoachRuntime(p).respond(turn(), [])),
    ).rejects.toMatchObject({
      name: 'CutoverUnanswered',
    });
    await expect(
      runTurn(turnDeadlineSignal(5_000, 300), () => channelCoachRuntime(p).respond(turn(), [])),
    ).rejects.not.toThrow(/gmail draft notice was not sent/);
  });
});
