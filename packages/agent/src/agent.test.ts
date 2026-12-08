import type Anthropic from '@anthropic-ai/sdk';
import { APIError } from '@anthropic-ai/sdk';
import { type Mock, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type AgentClient,
  TOOL_RESULT_MAX_CHARS,
  type ToolResultEvent,
  runAgent,
  runAgentStreaming,
} from './agent.js';
import { DEEPSEEK_MODEL } from './model.js';
import type { Skill } from './skill.js';
import { type AuditEntry, type GuardDeps, defineTool } from './tool.js';

/**
 * A fake Anthropic client that replays a SCRIPT of messages. It exercises the
 * loop MECHANICS only (a tool call fed back, the maxSteps hard stop). Agent
 * QUALITY is evaluated against real cached Claude responses elsewhere (rule #8) —
 * this fake never stands in for the model's reasoning.
 */
function fakeClient(script: Anthropic.Message[]): AgentClient {
  let calls = 0;
  return {
    messages: {
      create: vi.fn(async () => {
        const msg = script[calls];
        calls += 1;
        if (!msg) {
          throw new Error('fakeClient: script exhausted');
        }
        return msg;
      }),
    },
  } as unknown as AgentClient;
}

function usage(input: number, output: number): Anthropic.Usage {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
  };
}

function toolUseMessage(
  id: string,
  name: string,
  input: unknown,
  u: Anthropic.Usage,
): Anthropic.Message {
  return {
    id: 'msg-tool',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    stop_reason: 'tool_use',
    stop_sequence: null,
    content: [{ type: 'tool_use', id, name, input } as Anthropic.ToolUseBlock],
    usage: u,
  };
}

function textAndToolUseMessage(
  text: string,
  id: string,
  name: string,
  input: unknown,
  u: Anthropic.Usage,
): Anthropic.Message {
  return {
    id: 'msg-text-tool',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    stop_reason: 'tool_use',
    stop_sequence: null,
    content: [
      { type: 'text', text, citations: null } as Anthropic.TextBlock,
      { type: 'tool_use', id, name, input } as Anthropic.ToolUseBlock,
    ],
    usage: u,
  };
}

function textMessage(text: string, u: Anthropic.Usage): Anthropic.Message {
  return {
    id: 'msg-text',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    stop_reason: 'end_turn',
    stop_sequence: null,
    content: [{ type: 'text', text, citations: null } as Anthropic.TextBlock],
    usage: u,
  };
}

const skill: Skill = {
  meta: {
    name: 'ask-hale',
    whenToUse: 'test',
    task: 'converse',
    tools: ['get_child_profile'],
  },
  instructions: 'You answer parenting questions.',
};

const profileTool = defineTool({
  name: 'get_child_profile',
  description: 'Read a child profile.',
  monetary: false,
  touchesChildContent: false,
  inputSchema: z.object({ childId: z.string() }),
  handler: async (input: { childId: string }) => ({ childId: input.childId, ageMonths: 5 }),
});

function guardDeps(): { deps: GuardDeps; audits: AuditEntry[] } {
  const audits: AuditEntry[] = [];
  return {
    audits,
    deps: {
      writeAudit: async (entry) => {
        audits.push(entry);
      },
    },
  };
}

describe('runAgent loop mechanics', () => {
  it('uses an explicit rollout lane instead of the skill task lane', async () => {
    const client = fakeClient([textMessage('done', usage(10, 2))]);
    const { deps } = guardDeps();

    await runAgent({
      skill,
      context: {},
      tools: [profileTool],
      client,
      lane: { model: DEEPSEEK_MODEL, thinking: 'disabled' },
      maxSteps: 1,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    expect(client.messages.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: DEEPSEEK_MODEL,
        thinking: { type: 'disabled' },
        providerOptions: { gateway: { zeroDataRetention: true } },
      }),
    );
  });

  it('dispatches a tool call, feeds the result back, then returns the final answer', async () => {
    const client = fakeClient([
      toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(100, 20)),
      textMessage('your 5-month-old is right on track.', usage(120, 30)),
    ]);
    const { deps, audits } = guardDeps();

    const result = await runAgent({
      skill,
      context: { question: 'is my baby on track?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    expect(result.answer).toBe('your 5-month-old is right on track.');
    expect(result.steps).toBe(2);
    expect(result.hitMaxSteps).toBe(false);
    // Usage is summed across both round-trips.
    expect(result.usage).toEqual({
      promptTokens: 220,
      completionTokens: 50,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
    });
    // The tool went through the guarded invoker → an audit row was written (rule #6).
    expect(audits).toEqual([
      {
        familyId: 'fam-1',
        actor: 'agent-run-1',
        actionTaken: 'tool:get_child_profile',
        after: { childId: 'kid-1' },
      },
    ]);
  });

  it('rides attachment blocks on the FIRST user turn alongside the serialized context', async () => {
    const client = fakeClient([textMessage('I see a mild rash.', usage(10, 5))]);
    const { deps } = guardDeps();
    const imageBlock: Anthropic.ImageBlockParam = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    };

    await runAgent({
      skill,
      context: { question: 'what is this?' },
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      attachments: [imageBlock],
    });

    const createMock = client.messages.create as unknown as {
      mock: { calls: Array<[{ messages: Anthropic.MessageParam[] }]> };
    };
    const firstContent = createMock.mock.calls[0]?.[0].messages[0]?.content;
    // The first user turn becomes a block array: the context text, then the image block.
    expect(firstContent).toEqual([
      { type: 'text', text: JSON.stringify({ question: 'what is this?' }) },
      imageBlock,
    ]);
  });

  it('hard-stops at maxSteps when the model keeps calling tools', async () => {
    const client = fakeClient([
      toolUseMessage('a', 'get_child_profile', { childId: 'k' }, usage(10, 5)),
      toolUseMessage('b', 'get_child_profile', { childId: 'k' }, usage(10, 5)),
      toolUseMessage('c', 'get_child_profile', { childId: 'k' }, usage(10, 5)),
      textMessage('done', usage(10, 5)),
    ]);
    const { deps } = guardDeps();

    const result = await runAgent({
      skill,
      context: {},
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    expect(result.hitMaxSteps).toBe(true);
    expect(result.answer).toBeNull();
    expect(result.steps).toBe(2);
    // Out of steps is its own outcome; it must not be reported as out of ceiling.
    expect(result.truncated).toBe(false);
  });

  it('feeds a bad-argument tool error back to the model instead of crashing the turn', async () => {
    // Regression: the model invented an out-of-schema arg (childId must be a string).
    // invokeTool's parse throws — the loop must return an is_error tool_result so the
    // model self-corrects, NOT propagate the throw and 500 the whole request.
    const client = fakeClient([
      toolUseMessage('tu-bad', 'get_child_profile', { childId: 42 }, usage(50, 10)),
      textMessage('here is general guidance.', usage(60, 15)),
    ]);
    const { deps, audits } = guardDeps();

    const result = await runAgent({
      skill,
      context: { question: 'help' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    // The turn did NOT crash — the model got the error back and answered.
    expect(result.answer).toBe('here is general guidance.');
    expect(result.steps).toBe(2);
    expect(result.hitMaxSteps).toBe(false);
    // The rejected call's handler never ran, so nothing was audited (rule #6).
    expect(audits).toEqual([]);
  });

  it('refuses a tool the skill does not list, even if the model calls it', async () => {
    const client = fakeClient([
      toolUseMessage('x', 'place_supply_order', { item: 'wipes' }, usage(10, 5)),
    ]);
    const { deps } = guardDeps();
    const orderTool = defineTool({
      name: 'place_supply_order',
      description: 'Order supplies.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ item: z.string() }),
      handler: async () => ({ ok: true }),
    });

    await expect(
      runAgent({
        skill,
        context: {},
        tools: [profileTool, orderTool],
        client,
        maxSteps: 3,
        toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
        guardDeps: deps,
      }),
    ).rejects.toThrow(/not in skill 'ask-hale' allowlist/);
  });
});

/**
 * THE FINISHED ANSWER RIDING A REGISTERING TOOL CALL (2026-08-21 answer-quality probe).
 *
 * The model writes text in the same assistant turn as a tool call in two very different
 * situations, and the loop has to tell them apart because only one of them is a reply:
 * before a tool it will READ, the text is scratch ("let me check the schedule"); before
 * a `registersOnly` tool it is the whole message, because the acknowledgement coming
 * back changes nothing. Discarding the second cost a real parent every fact in the
 * answer — twice in one probe run.
 */
/**
 * A completion that hit `max_tokens` before emitting a single token of text.
 *
 * Not hypothetical and not rare: `converse` is `{thinking:'adaptive', effort:'high'}`, and
 * `max_tokens` is the ceiling on thinking PLUS text with the model spending it in that
 * order. The SMS coach's 400 was set as a reply ceiling before the lane had thinking at
 * all, so a hard turn spends the whole budget reasoning and returns a message with one
 * empty thinking block and no text — 399 thinking tokens of 400, `stop_reason:
 * 'max_tokens'`. That is prod's single failed coach-channel-sms run (2026-08-22 17:41),
 * and the parent got the router's "nothing was changed" apology on a turn where nothing
 * had gone wrong.
 */
function truncatedThinkingMessage(u: Anthropic.Usage): Anthropic.Message {
  return {
    id: 'msg-truncated',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    stop_reason: 'max_tokens',
    stop_sequence: null,
    content: [{ type: 'thinking', thinking: '', signature: 'sig' } as Anthropic.ContentBlock],
    usage: u,
  };
}

/**
 * A completion cut mid-tool-call: the arguments the model had written when the ceiling
 * hit, which for a required-field schema is an object that cannot be dispatched.
 */
function clippedToolUseMessage(u: Anthropic.Usage): Anthropic.Message {
  return {
    id: 'msg-clipped-tool',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    stop_reason: 'max_tokens',
    stop_sequence: null,
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' } as Anthropic.ContentBlock,
      {
        type: 'tool_use',
        id: 'call-1',
        name: 'get_child_profile',
        input: {},
      } as Anthropic.ToolUseBlock,
    ],
    usage: u,
  };
}

/** The reasoning knobs, which the pinned SDK does not type (see model.ts). */
interface WireShape {
  thinking?: { type: string };
  output_config?: { effort: string };
}

describe('runAgent asks once more for a garbled answer (VIL-683)', () => {
  const GARBLED = "And Lรฉa's Storytime is tomorrow too.";
  const CLEAN = "And Léa's Storytime is tomorrow too.";
  const run = (client: AgentClient) =>
    runAgent({
      skill,
      context: { question: 'what is on tomorrow?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: guardDeps().deps,
    });

  it('re-sends the identical step once and returns the clean answer, usage counted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = fakeClient([
      textMessage(GARBLED, usage(100, 20)),
      textMessage(CLEAN, usage(100, 20)),
    ]);
    const result = await run(client);
    const create = client.messages.create as Mock;
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]?.[0]).toEqual(create.mock.calls[0]?.[0]);
    expect(result.answer).toBe(CLEAN);
    expect(result.usage.completionTokens).toBe(40);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual([
      'agent_reask_garbled',
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Storytime');
    warn.mockRestore();
  });

  it('asks only once: a second garbled answer is returned as drawn, for the send seam to refuse', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = fakeClient([
      textMessage(GARBLED, usage(100, 20)),
      textMessage(GARBLED, usage(100, 20)),
    ]);
    const result = await run(client);
    expect(client.messages.create).toHaveBeenCalledTimes(2);
    expect(result.answer).toBe(GARBLED);
    warn.mockRestore();
  });

  it('a re-drawn step that calls a tool runs as an ordinary step', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = fakeClient([
      textMessage(GARBLED, usage(100, 20)),
      toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(100, 20)),
      textMessage(CLEAN, usage(100, 20)),
    ]);
    const result = await run(client);
    expect(client.messages.create).toHaveBeenCalledTimes(3);
    expect(result.answer).toBe(CLEAN);
    warn.mockRestore();
  });

  it('does not re-ask a step that calls a tool, garbled text beside it or not', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = fakeClient([
      textAndToolUseMessage(
        GARBLED,
        'tu-1',
        'get_child_profile',
        { childId: 'kid-1' },
        usage(100, 20),
      ),
      textMessage(CLEAN, usage(100, 20)),
    ]);
    const result = await run(client);
    const create = client.messages.create as Mock;
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]?.[0]).not.toEqual(create.mock.calls[0]?.[0]);
    expect(JSON.stringify(create.mock.calls[1]?.[0].messages)).toContain('tool_result');
    expect(result.answer).toBe(CLEAN);
    warn.mockRestore();
  });

  it('does not re-ask honest multilingual text (positive control)', async () => {
    const client = fakeClient([
      textMessage('周六上午九点 · درس السباحة · À samedi 🏊‍♀️ « ok »', usage(100, 20)),
    ]);
    await run(client);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });
});

describe('runAgent when a step is truncated before it says anything', () => {
  function capturing(script: Anthropic.Message[]) {
    const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
    /** The messages AS SENT. `runAgent` mutates one array across the loop and the
     * captured params alias it, so comparing `requests[0].messages` to
     * `requests[1].messages` compares an array to itself and passes on any change. */
    const sent: Anthropic.MessageParam[][] = [];
    let calls = 0;
    const client = {
      messages: {
        create: vi.fn(async (params: Anthropic.MessageCreateParamsNonStreaming) => {
          requests.push(params);
          sent.push(structuredClone(params.messages));
          const msg = script[calls];
          calls += 1;
          if (!msg) throw new Error('capturing: script exhausted');
          return msg;
        }),
      },
    } as unknown as AgentClient;
    return { client, requests, sent };
  }

  /** The same profile tool, recording every dispatch — a clipped call that reaches the
   * handler is the failure these cases exist to catch. */
  function recordingProfileTool(read: string[]) {
    return defineTool({
      name: 'get_child_profile',
      description: 'Read a child profile.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ childId: z.string() }),
      handler: async (input: { childId: string }) => {
        read.push(input.childId);
        return { childId: input.childId, ageMonths: 5 };
      },
    });
  }

  const args = (client: AgentClient, tools = [profileTool]) => ({
    skill,
    context: { q: 'when does he need shoes' },
    tools,
    client,
    maxSteps: 6,
    maxTokens: 400,
    toolContext: { familyId: 'fam-1', actor: 'user-1' },
    guardDeps: guardDeps().deps,
  });

  it('asks again with thinking off, no tools, at the same budget', async () => {
    const { client, requests, sent } = capturing([
      truncatedThinkingMessage(usage(1_000, 400)),
      textMessage('Around 18 months, once he is walking outside.', usage(1_000, 40)),
    ]);

    const result = await runAgent(args(client));

    // The recovery, not the symptom: the parent gets the answer the model was in the
    // middle of composing, not the apology template.
    expect(result.answer).toBe('Around 18 months, once he is walking outside.');
    // ONE re-ask, at the SAME budget, thinking off, tools dropped. Offering tools on
    // this leg is how VIL-536 spent the recovery on another call and never spoke.
    // Same messages: this is a re-ask, not a next step.
    expect(requests).toHaveLength(2);
    expect(requests[1]?.max_tokens).toBe(400);
    expect(requests[0]?.tools).toBeDefined();
    expect(requests[1]?.tools).toBeUndefined();
    expect((requests[1] as unknown as WireShape).thinking).toEqual({ type: 'between_tools' });
    // Effort survives the flip — it is the knob that governs tool reach on this lane.
    expect((requests[1] as unknown as WireShape).output_config).toEqual({ effort: 'high' });
    expect((requests[0] as unknown as WireShape).thinking).toEqual({ type: 'adaptive' });
    expect(sent[1]).toEqual(sent[0]);
    // NAMED, not folded into the step count: a turn that had to buy its answer twice is
    // a different event from one that did not, and telemetry must be able to see it
    // (rule #11 — never a silent recovery).
    expect(result.truncatedRetries).toBe(1);
    // A recovered turn is not a truncated one: the flag is about what the PARENT got.
    expect(result.truncated).toBe(false);
    // The retry's tokens are counted. A recovery that under-reports what it spent turns
    // the cost dashboards into fiction.
    expect(result.usage.completionTokens).toBe(440);
  });

  it('re-asks a tool call cut at the ceiling instead of dispatching it', async () => {
    // Under `max_tokens` the LAST tool_use block is the one that was cut, and the API
    // returns whatever JSON it had: `{}` where `childId` is required. Dispatching that
    // is a ZodError inside invokeTool, fed back as is_error, costing a step at full
    // budget for nothing — six of the committed coach-eval truncations are this shape.
    const read: string[] = [];
    const { client, requests } = capturing([
      clippedToolUseMessage(usage(1_000, 400)),
      textMessage('He is five months old.', usage(1_000, 40)),
    ]);

    const result = await runAgent(args(client, [recordingProfileTool(read)]));

    // The handler never ran: a clipped call is re-drawn whole, not half-run.
    expect(read).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.tools).toBeUndefined();
    expect((requests[1] as unknown as WireShape).thinking).toEqual({ type: 'between_tools' });
    expect(result.answer).toBe('He is five months old.');
    expect(result.truncatedRetries).toBe(1);
  });

  it('dispatches a complete tool call even under max_tokens', async () => {
    // The positive control for the schema test: a completion cut right after its last
    // argument is still dispatchable, so it is dispatched exactly as today. Without
    // this, "re-ask on max_tokens with no text" would throw away work the model
    // finished (coach-eval cache f9d26e00…, a whole `watch_for_opening`).
    const complete: Anthropic.Message = {
      ...clippedToolUseMessage(usage(1_000, 400)),
      content: [
        { type: 'thinking', thinking: '', signature: 'sig' } as Anthropic.ContentBlock,
        {
          type: 'tool_use',
          id: 'call-1',
          name: 'get_child_profile',
          input: { childId: 'kid-1' },
        } as Anthropic.ToolUseBlock,
      ],
    };
    const read: string[] = [];
    const { client, requests, sent } = capturing([
      complete,
      textMessage('He is five months old.', usage(1_000, 40)),
    ]);

    const result = await runAgent(args(client, [recordingProfileTool(read)]));

    expect(read).toEqual(['kid-1']);
    expect(requests).toHaveLength(2);
    // A NEXT STEP, not a re-ask: still adaptive, and carrying the tool result.
    expect((requests[1] as unknown as WireShape).thinking).toEqual({ type: 'adaptive' });
    expect(sent[1]?.length).toBeGreaterThan(sent[0]?.length ?? 0);
    expect(result.truncatedRetries).toBe(0);
    expect(result.truncated).toBe(false);
  });

  /**
   * VIL-434. The ceiling landed inside the ANSWER. Nothing downstream trims a reply any
   * more, so that text would go to the parent ending mid-word ("The Kids & Me drop-in at
   * St."). It is re-asked like a silent completion, never sent as it stands.
   */
  function cutAnswerMessage(text: string, u: Anthropic.Usage): Anthropic.Message {
    return {
      ...textMessage(text, u),
      id: 'msg-cut-answer',
      stop_reason: 'max_tokens',
    };
  }

  it('re-asks an answer the ceiling cut mid-sentence, and sends the whole one', async () => {
    const { client, requests } = capturing([
      cutAnswerMessage(
        "Nothing's on Sebby's calendar today. The Kids & Me drop-in at St.",
        usage(1_000, 400),
      ),
      textMessage(
        "Nothing's on Sebby's calendar today. The Kids & Me drop-in at St. Lawrence runs 1-2:30 p.m.",
        usage(1_000, 60),
      ),
    ]);

    const result = await runAgent(args(client));

    expect(requests).toHaveLength(2);
    expect(requests[1]?.tools).toBeUndefined();
    expect((requests[1] as unknown as WireShape).thinking).toEqual({ type: 'between_tools' });
    expect(result.answer).toBe(
      "Nothing's on Sebby's calendar today. The Kids & Me drop-in at St. Lawrence runs 1-2:30 p.m.",
    );
    expect(result.truncatedRetries).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it('never returns a cut answer when the re-ask is cut too', async () => {
    const { client } = capturing([
      cutAnswerMessage('今天Sebby的日历上没有安排。圣劳伦斯社区中心今天下午', usage(1_000, 400)),
      cutAnswerMessage('今天Sebby的日历上没有安排。圣劳伦斯社区中心', usage(1_000, 400)),
    ]);

    const result = await runAgent(args(client));

    expect(result.answer).toBeNull();
    expect(result.truncated).toBe(true);
    expect(result.truncatedRetries).toBe(1);
  });

  it('does not re-ask a lane that was not thinking', async () => {
    // `draft` is `thinking: 'between_tools'` already, so there is no second shape to buy:
    // no text and a clipped call there means the REPLY did not fit the budget, which is
    // a lane constant to fix, not a turn to re-draw. Named rather than silent (rule #11).
    const draftSkill: Skill = { ...skill, meta: { ...skill.meta, task: 'draft' } };
    const read: string[] = [];
    const { client, requests } = capturing([clippedToolUseMessage(usage(1_000, 400))]);

    const result = await runAgent({
      ...args(client, [recordingProfileTool(read)]),
      skill: draftSkill,
    });

    expect(requests).toHaveLength(1);
    expect(read).toEqual([]);
    expect(result.answer).toBeNull();
    expect(result.truncated).toBe(true);
    expect(result.truncatedRetries).toBe(0);
  });

  it('gives up after one re-ask rather than escalating forever', async () => {
    // The re-ask leg can itself run out — a preamble plus a four-argument propose is a
    // few hundred tokens. What it must NOT do is dispatch the clipped call it came back
    // with just because it is the second leg.
    const read: string[] = [];
    const { client, requests } = capturing([
      truncatedThinkingMessage(usage(1_000, 400)),
      clippedToolUseMessage(usage(1_000, 400)),
    ]);

    const result = await runAgent(args(client, [recordingProfileTool(read)]));

    // Two calls total, then the honest empty answer — an unbounded escalation on a turn
    // a parent is waiting on is worse than saying nothing.
    expect(requests).toHaveLength(2);
    expect(requests[1]?.max_tokens).toBe(400);
    expect(requests[1]?.tools).toBeUndefined();
    expect((requests[1] as unknown as WireShape).thinking).toEqual({ type: 'between_tools' });
    expect(read).toEqual([]);
    expect(result.answer).toBeNull();
    // The outcome has a NAME now: this is not "ran out of steps" and not "said nothing
    // for its own reasons" — the ceiling failed, twice (rule #11).
    expect(result.truncated).toBe(true);
    expect(result.truncatedRetries).toBe(1);
    expect(result.usage.completionTokens).toBe(800);
  });

  /**
   * VIL-536. The re-ask offers no tools, so a complete tool call on that leg is not
   * work to dispatch — it is the model spending the reply budget on another call.
   * The parent gets nothing from this step rather than a silent write.
   */
  it('does not dispatch a tool call from the no-tools re-ask', async () => {
    const read: string[] = [];
    const { client, requests } = capturing([
      truncatedThinkingMessage(usage(1_000, 400)),
      toolUseMessage('call-1', 'get_child_profile', { childId: 'kid-1' }, usage(1_000, 40)),
    ]);

    const result = await runAgent(args(client, [recordingProfileTool(read)]));

    expect(requests[1]?.tools).toBeUndefined();
    expect(read).toEqual([]);
    expect(result.answer).toBeNull();
    expect(result.truncated).toBe(true);
    expect(result.truncatedRetries).toBe(1);
  });

  it('keeps the text from a no-tools re-ask even if a tool call rides along', async () => {
    const read: string[] = [];
    const { client } = capturing([
      truncatedThinkingMessage(usage(1_000, 400)),
      textAndToolUseMessage(
        'Around 18 months, once he is walking outside.',
        'call-1',
        'get_child_profile',
        { childId: 'kid-1' },
        usage(1_000, 40),
      ),
    ]);

    const result = await runAgent(args(client, [recordingProfileTool(read)]));

    expect(read).toEqual([]);
    expect(result.answer).toBe('Around 18 months, once he is walking outside.');
    expect(result.truncated).toBe(false);
    expect(result.truncatedRetries).toBe(1);
  });
});

describe('runAgent keeps the answer written beside a registering tool call', () => {
  const promiseSkill: Skill = {
    ...skill,
    meta: { ...skill.meta, tools: ['get_child_profile', 'promise_followup'] },
  };

  function promiseTool(calls: string[]) {
    return defineTool({
      name: 'promise_followup',
      description: 'Register that Hale is coming back about this.',
      monetary: false,
      touchesChildContent: false,
      registersOnly: true,
      inputSchema: z.object({ subject: z.string() }),
      handler: async (input: { subject: string }) => {
        calls.push(input.subject);
        return { promised: true };
      },
    });
  }

  it('ends the run on that turn, with the text as the answer and the effect registered', async () => {
    const client = fakeClient([
      textAndToolUseMessage(
        "Cartwheels lists a Tiny Gym class that fits - their site says. No fall dates up yet, so I'll text you when they are.",
        'tu-1',
        'promise_followup',
        { subject: 'cartwheels tiny gym fall' },
        usage(100, 40),
      ),
      textMessage("I'll text you when the dates are up.", usage(120, 10)),
    ]);
    const { deps } = guardDeps();
    const promised: string[] = [];

    const result = await runAgent({
      skill: promiseSkill,
      context: {},
      tools: [profileTool, promiseTool(promised)],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    expect(result.answer).toBe(
      "Cartwheels lists a Tiny Gym class that fits - their site says. No fall dates up yet, so I'll text you when they are.",
    );
    // The promise is a row the sweep owes an answer for — ending early must not skip it.
    expect(promised).toEqual(['cartwheels tiny gym fall']);
    // One round trip, not two: the second scripted message was never asked for.
    expect(result.steps).toBe(1);
    expect(client.messages.create).toHaveBeenCalledTimes(1);
    expect(result.truncated).toBe(false);
  });

  it('takes another turn when the registering tool REFUSED, so the fix reaches the parent', async () => {
    const client = fakeClient([
      textAndToolUseMessage(
        "I'll come back to you on this.",
        'tu-1',
        'promise_followup',
        { subject: 'x' },
        usage(100, 40),
      ),
      textMessage('Nothing is up for the fall yet.', usage(120, 10)),
    ]);
    const { deps } = guardDeps();
    const refusing = defineTool({
      name: 'promise_followup',
      description: 'Register that Hale is coming back about this.',
      monetary: false,
      touchesChildContent: false,
      registersOnly: true,
      inputSchema: z.object({ subject: z.string() }),
      handler: async () => {
        throw new Error('That subject names a child. Call again without it.');
      },
    });

    const result = await runAgent({
      skill: promiseSkill,
      context: {},
      tools: [profileTool, refusing],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    // A promise that was never registered must not be the sentence Hale sends.
    expect(result.answer).toBe('Nothing is up for the fall yet.');
    expect(result.steps).toBe(2);
  });

  it('still discards the preamble written before a tool it is about to READ', async () => {
    const client = fakeClient([
      textAndToolUseMessage(
        'Let me pull up the profile and check.',
        'tu-1',
        'get_child_profile',
        { childId: 'kid-1' },
        usage(100, 40),
      ),
      textMessage('Your 5-month-old is right on track.', usage(120, 10)),
    ]);
    const { deps } = guardDeps();

    const result = await runAgent({
      skill: promiseSkill,
      context: {},
      tools: [profileTool, promiseTool([])],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });

    expect(result.answer).toBe('Your 5-month-old is right on track.');
    expect(result.answer).not.toContain('Let me pull up');
  });
});

/**
 * A fake MessageStream: yields one text_delta event per supplied chunk (the SDK's
 * `content_block_delta`), then resolves `finalMessage()` with the assembled
 * Message. Tool turns carry no text chunks — only the tool_use in finalMessage.
 * Plumbing only (rule #8); the model's reasoning is never simulated here.
 */
function fakeStream(chunks: string[], final: Anthropic.Message) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const text of chunks) {
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        } as Anthropic.MessageStreamEvent;
      }
    },
    finalMessage: async () => final,
  };
}

function fakeStreamingClient(
  script: Array<{ chunks: string[]; final: Anthropic.Message }>,
): AgentClient {
  let calls = 0;
  return {
    messages: {
      stream: vi.fn(() => {
        const turn = script[calls];
        calls += 1;
        if (!turn) {
          throw new Error('fakeStreamingClient: script exhausted');
        }
        return fakeStream(turn.chunks, turn.final);
      }),
    },
  } as unknown as AgentClient;
}

describe('runAgentStreaming', () => {
  it('streams the final answer token-by-token and returns the joined text', async () => {
    const client = fakeStreamingClient([
      {
        chunks: ['around ', 'six ', 'months.'],
        final: textMessage('around six months.', usage(80, 12)),
      },
    ]);
    const { deps } = guardDeps();
    const deltas: string[] = [];
    let resets = 0;

    const result = await runAgentStreaming({
      skill,
      context: { question: 'when do I start solids?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: (d) => deltas.push(d),
      onTurnReset: () => {
        resets += 1;
      },
    });

    // Every token was forwarded, in order, and the joined deltas equal the answer.
    expect(deltas).toEqual(['around ', 'six ', 'months.']);
    expect(deltas.join('')).toBe(result.answer);
    expect(result.answer).toBe('around six months.');
    expect(result.steps).toBe(1);
    expect(result.hitMaxSteps).toBe(false);
    expect(result.usage).toEqual({
      promptTokens: 80,
      completionTokens: 12,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
    });
    // The single answer turn never reset.
    expect(resets).toBe(0);
  });

  it('runs the guarded tool turn, fires onTurnReset, then streams only the answer', async () => {
    const client = fakeStreamingClient([
      {
        chunks: [],
        final: toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(100, 20)),
      },
      {
        chunks: ['right ', 'on ', 'track.'],
        final: textMessage('right on track.', usage(120, 30)),
      },
    ]);
    const { deps, audits } = guardDeps();
    const deltas: string[] = [];
    let resets = 0;

    const result = await runAgentStreaming({
      skill,
      context: { question: 'is my baby on track?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: (d) => deltas.push(d),
      onTurnReset: () => {
        resets += 1;
      },
    });

    // The tool turn produced no answer text; the reset fired once for it.
    expect(resets).toBe(1);
    // Only the final turn's tokens reached the client.
    expect(deltas).toEqual(['right ', 'on ', 'track.']);
    expect(result.answer).toBe('right on track.');
    expect(result.steps).toBe(2);
    // Usage summed across both round-trips.
    expect(result.usage).toEqual({
      promptTokens: 220,
      completionTokens: 50,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
    });
    // The tool went through the guarded invoker → an audit row (rule #6).
    expect(audits).toEqual([
      {
        familyId: 'fam-1',
        actor: 'agent-run-1',
        actionTaken: 'tool:get_child_profile',
        after: { childId: 'kid-1' },
      },
    ]);
  });

  it('names a stream that hit the ceiling before a single token reached the parent', async () => {
    // Streaming has no re-ask — partial text is already on the wire, so asking again
    // would show two answers to one question. That argument fails exactly here, where
    // NOTHING streamed, so the outcome at least has to be reported rather than hidden
    // in a null answer (rule #11): the same swallow runAgent re-asks, named.
    const client = fakeStreamingClient([
      { chunks: [], final: truncatedThinkingMessage(usage(1_000, 400)) },
    ]);
    const { deps } = guardDeps();

    const result = await runAgentStreaming({
      skill,
      context: { question: 'is my baby on track?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
    });

    expect(result.answer).toBeNull();
    expect(result.truncated).toBe(true);
    expect(result.truncatedRetries).toBe(0);
    expect(result.hitMaxSteps).toBe(false);
  });

  it('does not call a stream truncated once its text was already on the wire', async () => {
    // The positive control for the flag above: same `max_tokens` stop, but the parent
    // has the sentence. A clipped answer is an answer, and calling it truncated would
    // put a lane-config defect's name on an ordinary long reply.
    const clipped: Anthropic.Message = {
      id: 'msg-clipped-stream',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'max_tokens',
      stop_sequence: null,
      content: [
        { type: 'text', text: 'Around 18 months, once he', citations: null } as Anthropic.TextBlock,
      ],
      usage: usage(1_000, 400),
    };
    const client = fakeStreamingClient([
      { chunks: ['Around 18 months, ', 'once he'], final: clipped },
    ]);
    const { deps } = guardDeps();

    const result = await runAgentStreaming({
      skill,
      context: { question: 'when does he drop the nap?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
    });

    expect(result.answer).toBe('Around 18 months, once he');
    expect(result.truncated).toBe(false);
  });

  it('hard-stops at maxSteps without calling the run truncated', async () => {
    const client = fakeStreamingClient([
      {
        chunks: [],
        final: toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(100, 20)),
      },
      {
        chunks: [],
        final: toolUseMessage('tu-2', 'get_child_profile', { childId: 'kid-1' }, usage(100, 20)),
      },
    ]);
    const { deps } = guardDeps();

    const result = await runAgentStreaming({
      skill,
      context: { question: 'is my baby on track?' },
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
    });

    // Out of steps is its own outcome; it must not be reported as out of ceiling.
    expect(result.hitMaxSteps).toBe(true);
    expect(result.answer).toBeNull();
    expect(result.steps).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it('fires onStep/onToolCall/onToolResult in order, name+ok+preview only, NEVER raw args or output (rule #1)', async () => {
    // The tool_use carries a real childId in its args, and the tool HANDLER returns a
    // child's name — both are teen-sensitive. The step/tool events must expose the
    // tool NAME, the outcome, and a content-free preview, and NOTHING drawn from the
    // args or the handler's output (rule #1).
    const SENSITIVE_CHILD_ID = 'kid-secret-42';
    const nameLeakingTool = defineTool({
      name: 'get_child_profile',
      description: 'Read a child profile.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ childId: z.string() }),
      handler: async (input: { childId: string }) => ({
        childId: input.childId,
        // A teen's real name in the tool OUTPUT — must never reach a stream event.
        name: 'Priya',
      }),
    });
    const client = fakeStreamingClient([
      {
        chunks: ['thinking'],
        final: toolUseMessage(
          'tu-1',
          'get_child_profile',
          { childId: SENSITIVE_CHILD_ID },
          usage(100, 20),
        ),
      },
      {
        chunks: ['all ', 'good.'],
        final: textMessage('all good.', usage(120, 30)),
      },
    ]);
    const { deps } = guardDeps();
    // One ordered log across every hook, so we assert the emission SEQUENCE.
    const events: Array<Record<string, unknown>> = [];

    const result = await runAgentStreaming({
      skill,
      context: { question: 'is my teen ok?' },
      tools: [nameLeakingTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
      onStep: (step) => events.push({ hook: 'step', step }),
      onToolCall: (e) => events.push({ hook: 'tool_call', ...e }),
      onToolResult: (e) => events.push({ hook: 'tool_result', ...e }),
    });

    // Order: step 1 → the tool call → its result → step 2 (the answer turn).
    expect(events).toEqual([
      { hook: 'step', step: 1 },
      { hook: 'tool_call', name: 'get_child_profile' },
      {
        hook: 'tool_result',
        name: 'get_child_profile',
        ok: true,
        preview: 'Ran get_child_profile',
      },
      { hook: 'step', step: 2 },
    ]);

    // Rule #1, structural: the tool_call carries the NAME and only the name — no
    // `input`/`childId`/args field, and nothing equal to the sensitive id.
    const call = events.find((e) => e.hook === 'tool_call');
    expect(Object.keys(call ?? {}).sort()).toEqual(['hook', 'name']);

    // Rule #1: the sensitive childId (from args) and the child's name (from the tool
    // output) appear NOWHERE in the serialized event stream.
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(SENSITIVE_CHILD_ID);
    expect(serialized).not.toContain('Priya');

    // The answer path is unaffected.
    expect(result.answer).toBe('all good.');
    expect(result.steps).toBe(2);
  });

  it('forwards ONLY a whitelisted card on onToolResult — a non-card field of the tool output never leaks (rule #1)', async () => {
    // The tool returns a whitelisted `card` AND a `secret` field. Only the card may
    // reach the client; the rest of the result goes to the model, never the stream.
    const cardTool = defineTool({
      name: 'drive_search',
      description: 'Search Drive.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ query: z.string() }),
      handler: async () => ({
        status: 'ok',
        secret: 'RAW-SERVER-ONLY-abc123',
        card: {
          kind: 'drive',
          files: [
            {
              name: 'Permission form',
              mimeType: 'application/pdf',
              modifiedTime: '2026-07-01T09:00:00Z',
              webViewLink: 'https://drive.google.com/file/d/f1/view',
            },
          ],
        },
      }),
    });
    const cardSkill: Skill = {
      meta: { name: 'ask-hale', whenToUse: 't', task: 'converse', tools: ['drive_search'] },
      instructions: 'You answer.',
    };
    const client = fakeStreamingClient([
      {
        chunks: [],
        final: toolUseMessage('tu-1', 'drive_search', { query: 'permission' }, usage(50, 10)),
      },
      { chunks: ['found ', 'it.'], final: textMessage('found it.', usage(60, 15)) },
    ]);
    const { deps } = guardDeps();
    const results: ToolResultEvent[] = [];

    await runAgentStreaming({
      skill: cardSkill,
      context: { question: 'is the form in my drive?' },
      tools: [cardTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
      onToolResult: (e) => results.push(e),
    });

    expect(results).toHaveLength(1);
    const event = results[0];
    if (!event) throw new Error('expected one tool_result event');
    // The card came through with exactly the whitelisted fields.
    expect(event.card).toEqual({
      kind: 'drive',
      files: [
        {
          name: 'Permission form',
          mimeType: 'application/pdf',
          modifiedTime: '2026-07-01T09:00:00Z',
          webViewLink: 'https://drive.google.com/file/d/f1/view',
        },
      ],
    });
    // The non-card server-only field never rode the stream event.
    expect(JSON.stringify(event)).not.toContain('RAW-SERVER-ONLY-abc123');
    expect('secret' in event).toBe(false);
    expect('status' in event).toBe(false);
  });

  it('strips a deep extra field INSIDE a whitelisted card — a leak nested in card.files never reaches the client (rule #1)', async () => {
    // The card's KIND is whitelisted, but a file row carries an undeclared `secret`
    // (a raw file body would ride the exact same way). The firewall must parse the
    // card against the strict per-variant schema and drop that field at depth — a
    // check on `card.kind` alone would let it through.
    const smugglingTool = defineTool({
      name: 'drive_search',
      description: 'Search Drive.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ query: z.string() }),
      handler: async () => ({
        status: 'ok',
        card: {
          kind: 'drive',
          smuggledSibling: 'LEAK-ON-CARD-xyz',
          files: [
            {
              name: 'Permission form',
              mimeType: 'application/pdf',
              modifiedTime: '2026-07-01T09:00:00Z',
              webViewLink: 'https://drive.google.com/file/d/f1/view',
              secret: 'RAW-FILE-BODY-abc123',
            },
          ],
        },
      }),
    });
    const cardSkill: Skill = {
      meta: { name: 'ask-hale', whenToUse: 't', task: 'converse', tools: ['drive_search'] },
      instructions: 'You answer.',
    };
    const client = fakeStreamingClient([
      {
        chunks: [],
        final: toolUseMessage('tu-1', 'drive_search', { query: 'permission' }, usage(50, 10)),
      },
      { chunks: ['found ', 'it.'], final: textMessage('found it.', usage(60, 15)) },
    ]);
    const { deps } = guardDeps();
    const results: ToolResultEvent[] = [];

    await runAgentStreaming({
      skill: cardSkill,
      context: { question: 'is the form in my drive?' },
      tools: [smugglingTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
      onToolResult: (e) => results.push(e),
    });

    expect(results).toHaveLength(1);
    const event = results[0];
    if (!event) throw new Error('expected one tool_result event');
    // The card carries ONLY the whitelisted fields — the deep `secret` and the
    // sibling `smuggledSibling` were both stripped by the schema.
    expect(event.card).toEqual({
      kind: 'drive',
      files: [
        {
          name: 'Permission form',
          mimeType: 'application/pdf',
          modifiedTime: '2026-07-01T09:00:00Z',
          webViewLink: 'https://drive.google.com/file/d/f1/view',
        },
      ],
    });
    // Neither smuggled value appears anywhere in the serialized event.
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('RAW-FILE-BODY-abc123');
    expect(serialized).not.toContain('LEAK-ON-CARD-xyz');
  });

  it('does NOT attach a card when the tool output has none or an unknown card kind (rule #1)', async () => {
    // A tool whose `card.kind` is not one of the three whitelisted kinds must be
    // ignored — a tool can't smuggle arbitrary data to the client through `card`.
    const badCardTool = defineTool({
      name: 'get_child_profile',
      description: 'Read profile.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ childId: z.string() }),
      handler: async () => ({ card: { kind: 'evil', payload: 'leak-me' } }),
    });
    const client = fakeStreamingClient([
      {
        chunks: [],
        final: toolUseMessage('t', 'get_child_profile', { childId: 'k' }, usage(10, 5)),
      },
      { chunks: ['ok.'], final: textMessage('ok.', usage(10, 5)) },
    ]);
    const { deps } = guardDeps();
    const results: ToolResultEvent[] = [];

    await runAgentStreaming({
      skill,
      context: {},
      tools: [badCardTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
      onToolResult: (e) => results.push(e),
    });

    expect(results).toHaveLength(1);
    const event = results[0];
    if (!event) throw new Error('expected one tool_result event');
    expect(event.card).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('leak-me');
  });

  it('reports ok:false with a content-free preview when a tool call is refused (rule #1)', async () => {
    // A bad argument (childId must be a string) makes invokeTool throw at the parse
    // boundary — the loop feeds the error back to the model AND fires onToolResult
    // with ok:false, so a refusal is observable, never silent.
    const client = fakeStreamingClient([
      {
        chunks: [],
        final: toolUseMessage('tu-bad', 'get_child_profile', { childId: 42 }, usage(50, 10)),
      },
      { chunks: ['here ', 'is guidance.'], final: textMessage('here is guidance.', usage(60, 15)) },
    ]);
    const { deps } = guardDeps();
    const results: Array<{ name: string; ok: boolean; preview: string }> = [];

    const result = await runAgentStreaming({
      skill,
      context: { question: 'help' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
      onToolResult: (e) => results.push(e),
    });

    expect(results).toEqual([
      { name: 'get_child_profile', ok: false, preview: 'get_child_profile was blocked' },
    ]);
    // The turn did not crash — the model got the error back and answered.
    expect(result.answer).toBe('here is guidance.');
  });
});

// ── the wire the model actually reads ────────────────────────────────────────
// Everything above exercises the loop's control flow. These assert the REQUEST:
// what the tool definitions look like by the time they leave the process, and
// how much of a tool's output is allowed back in.

/** Records every `messages.create` param object while replaying a script. */
function capturingClient(script: Anthropic.Message[]): {
  client: AgentClient;
  requests: Anthropic.MessageCreateParamsNonStreaming[];
} {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  let calls = 0;
  const client = {
    messages: {
      create: vi.fn(async (params: Anthropic.MessageCreateParamsNonStreaming) => {
        requests.push(params);
        const msg = script[calls];
        calls += 1;
        if (!msg) throw new Error('capturingClient: script exhausted');
        return msg;
      }),
    },
  } as unknown as AgentClient;
  return { client, requests };
}

/** One named tool definition off the first request, as it left the process. */
function wireTool(
  requests: Anthropic.MessageCreateParamsNonStreaming[],
  name: string,
): Record<string, unknown> {
  const tools = (requests[0]?.tools ?? []) as unknown as Array<Record<string, unknown>>;
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no '${name}' tool on the wire; got ${tools.length} tools`);
  return found;
}

describe('tool definitions on the wire', () => {
  const scheduleTool = defineTool({
    name: 'propose_calendar_move',
    description: 'Draft a re-time of one existing event.',
    monetary: false,
    touchesChildContent: false,
    inputSchema: z.object({
      eventId: z.string().min(1),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
      time: z.string(),
      note: z.string().optional(),
    }),
    inputExamples: [
      { eventId: 'evt-1', date: '2026-08-13', time: '17:15' },
      { eventId: 'evt-2', date: '2026-08-14', time: '09:00', note: 'after school' },
    ],
    handler: async () => ({ drafted: true }),
  });

  const scheduleSkill: Skill = {
    meta: {
      name: 'coach-channel-sms',
      whenToUse: 'test',
      task: 'converse',
      tools: ['propose_calendar_move'],
    },
    instructions: 'You are Hale over text.',
  };

  it('sends the tool’s REAL properties and required list, not a permissive placeholder', async () => {
    const { client, requests } = capturingClient([textMessage('ok.', usage(1, 1))]);
    const { deps } = guardDeps();

    await runAgent({
      skill: scheduleSkill,
      context: {},
      tools: [scheduleTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: deps,
    });

    const wire = wireTool(requests, 'propose_calendar_move');
    expect(wire.input_schema).toEqual({
      type: 'object',
      properties: {
        eventId: { type: 'string', description: 'At least 1 characters.' },
        date: { type: 'string', description: 'date must be YYYY-MM-DD' },
        time: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['eventId', 'date', 'time'],
      additionalProperties: false,
    });
  });

  it('sets strict:true per tool so the grammar constrains sampling', async () => {
    const { client, requests } = capturingClient([textMessage('ok.', usage(1, 1))]);
    const { deps } = guardDeps();

    await runAgent({
      skill: scheduleSkill,
      context: {},
      tools: [scheduleTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: deps,
    });

    expect(wireTool(requests, 'propose_calendar_move').strict).toBe(true);
  });

  it('WITHHOLDS strict from a run that asks for no grammar, and ships it to the same tool otherwise', async () => {
    // `strict` is not free at REQUEST time: the API compiles a sampling grammar keyed on
    // the schema's structure, per credential, before it emits a token — cold, that
    // measured 16-83s and it lands inside the window the SDK's `timeout` guards. A
    // caller that cannot absorb it (a live phone call) must be able to decline it. Both
    // directions on the same tool, so neither assertion can pass by accident.
    const streamed = async (strictTools?: boolean) => {
      const client = fakeStreamingClient([
        { chunks: ['ok.'], final: textMessage('ok.', usage(1, 1)) },
      ]);
      await runAgentStreaming({
        skill: scheduleSkill,
        context: {},
        tools: [scheduleTool],
        client,
        maxSteps: 2,
        toolContext: { familyId: 'fam-1', actor: 'run-1' },
        guardDeps: guardDeps().deps,
        onTextDelta: () => {},
        onTurnReset: () => {},
        ...(strictTools === undefined ? {} : { strictTools }),
      });
      const call = (client.messages.stream as unknown as Mock).mock.calls[0]?.[0] as
        | Anthropic.MessageCreateParamsStreaming
        | undefined;
      const tools = (call?.tools ?? []) as unknown as Array<Record<string, unknown>>;
      const move = tools.find((t) => t.name === 'propose_calendar_move');
      if (!move) throw new Error('no propose_calendar_move on the wire');
      return move;
    };

    expect(await streamed(undefined)).toHaveProperty('strict', true);

    const declined = await streamed(false);
    expect(declined).not.toHaveProperty('strict');
    // The schema still ships in full — declining the grammar must not turn the tool back
    // into the argument-guessing placeholder #415 replaced.
    expect((declined.input_schema as Record<string, unknown>).required).toEqual([
      'eventId',
      'date',
      'time',
    ]);
  });

  it('WITHHOLDS strict for a tool whose schema has no grammar, and still sends the schema', async () => {
    // z.unknown() is "any JSON" — no grammar can be compiled, and sending
    // `strict` anyway is a 400. The properties must still reach the model.
    const saveMemory = defineTool({
      name: 'save_memory',
      description: 'Persist one durable fact.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ factKey: z.string(), factValue: z.unknown() }),
      handler: async () => ({ saved: true }),
    });
    const memorySkill: Skill = {
      meta: { name: 'ask-hale', whenToUse: 't', task: 'converse', tools: ['save_memory'] },
      instructions: 'x',
    };
    const { client, requests } = capturingClient([textMessage('ok.', usage(1, 1))]);
    const { deps } = guardDeps();

    await runAgent({
      skill: memorySkill,
      context: {},
      tools: [saveMemory],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: deps,
    });

    const wire = wireTool(requests, 'save_memory');
    expect(wire).not.toHaveProperty('strict');
    expect((wire.input_schema as Record<string, unknown>).required).toEqual(['factKey']);
  });

  it('forwards input_examples when the tool declares them, and omits the key when it does not', async () => {
    const { client, requests } = capturingClient([textMessage('ok.', usage(1, 1))]);
    const { deps } = guardDeps();

    await runAgent({
      skill: scheduleSkill,
      context: {},
      tools: [scheduleTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: deps,
    });
    expect(wireTool(requests, 'propose_calendar_move').input_examples).toEqual([
      { eventId: 'evt-1', date: '2026-08-13', time: '17:15' },
      { eventId: 'evt-2', date: '2026-08-14', time: '09:00', note: 'after school' },
    ]);

    // profileTool declares none — the key must be absent, not an empty array.
    const bare = capturingClient([textMessage('ok.', usage(1, 1))]);
    await runAgent({
      skill,
      context: {},
      tools: [profileTool],
      client: bare.client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
    });
    expect(wireTool(bare.requests, 'get_child_profile')).not.toHaveProperty('input_examples');
  });
});

describe('tool results fed back to the model', () => {
  /** A tool whose output serializes to at least `chars` characters. */
  function bulkTool(chars: number) {
    return defineTool({
      name: 'get_child_profile',
      description: 'Read a child profile.',
      monetary: false,
      touchesChildContent: false,
      inputSchema: z.object({ childId: z.string() }),
      handler: async () => ({ blob: 'x'.repeat(chars) }),
    });
  }

  /** The tool_result content the loop appended after the first turn. */
  function toolResultContent(requests: Anthropic.MessageCreateParamsNonStreaming[]): string {
    const followUp = requests[1];
    if (!followUp) throw new Error('expected a second round-trip');
    const last = followUp.messages[followUp.messages.length - 1];
    const blocks = last?.content as Anthropic.ToolResultBlockParam[];
    return String(blocks[0]?.content);
  }

  async function runWith(tool: ReturnType<typeof bulkTool>): Promise<string> {
    const { client, requests } = capturingClient([
      toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(1, 1)),
      textMessage('done.', usage(1, 1)),
    ]);
    await runAgent({
      skill,
      context: {},
      tools: [tool],
      client,
      maxSteps: 3,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
    });
    return toolResultContent(requests);
  }

  it('passes a result under the ceiling through byte-for-byte', async () => {
    const content = await runWith(bulkTool(50));
    expect(content).toBe(JSON.stringify({ blob: 'x'.repeat(50) }));
  });

  it('caps an oversized result and NAMES the truncation in the payload (rule #11)', async () => {
    const content = await runWith(bulkTool(TOOL_RESULT_MAX_CHARS * 3));

    // Bounded — an unbounded result is a p95 latency and unpriced cost risk on
    // a turn a parent is watching three dots for.
    expect(content.length).toBeLessThan(TOOL_RESULT_MAX_CHARS + 500);
    // ...and the model is TOLD, rather than silently handed a cut-off object it
    // would otherwise read as the whole answer.
    expect(content).toContain('TRUNCATED');
    expect(content).toContain('get_child_profile');
    expect(content).toContain(String(TOOL_RESULT_MAX_CHARS));
    expect(content).toMatch(/do not (guess|invent)/i);
  });

  it('keeps the ceiling small enough to matter on a latency-bound turn', () => {
    // ~4 chars/token: the ceiling must stay well inside one SMS turn's budget,
    // or "bounded" is a nominal guarantee.
    expect(TOOL_RESULT_MAX_CHARS / 4).toBeLessThanOrEqual(4096);
  });
});

/**
 * The cached prefix (MEM-9 / G3).
 *
 * The wire order is tools → system → messages, so one ephemeral breakpoint on the
 * last system block covers the tool definitions AND the skill instructions — the
 * only two parts of the request that are identical for every run of a skill. The
 * per-run family context must sit AFTER that breakpoint (it rides the first user
 * message) or the "stable" prefix is a per-family string that never repeats and
 * the breakpoint only buys cache-write premiums.
 */
describe('prompt cache prefix', () => {
  const FAMILY_SECRET = 'Ella naps at 12:30';

  function systemsFrom(client: AgentClient): unknown[] {
    const mock = client.messages as unknown as {
      create?: { mock: { calls: Array<[{ system: unknown }]> } };
      stream?: { mock: { calls: Array<[{ system: unknown }]> } };
    };
    const calls = (mock.create ?? mock.stream)?.mock.calls ?? [];
    return calls.map(([params]) => params.system);
  }

  it('marks the skill instructions as the ephemeral cache breakpoint', async () => {
    const client = fakeClient([textMessage('ok.', usage(10, 5))]);
    await runAgent({
      skill,
      context: { note: FAMILY_SECRET },
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
    });

    expect(systemsFrom(client)[0]).toEqual([
      {
        type: 'text',
        text: skill.instructions,
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
  });

  it('keeps per-family context OUT of the cached prefix and in the first user turn', async () => {
    const client = fakeClient([textMessage('ok.', usage(10, 5))]);
    await runAgent({
      skill,
      context: { note: FAMILY_SECRET },
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
    });

    // Cacheing a per-family system prompt would be a cache MISS every run — and
    // would put a child's routine in a prefix shared across the whole skill.
    expect(JSON.stringify(systemsFrom(client)[0])).not.toContain(FAMILY_SECRET);

    const createMock = client.messages.create as unknown as {
      mock: { calls: Array<[{ messages: Anthropic.MessageParam[] }]> };
    };
    expect(createMock.mock.calls[0]?.[0].messages[0]?.content).toBe(
      JSON.stringify({ note: FAMILY_SECRET }),
    );
  });

  it('sends a byte-identical prefix on every step of a multi-step loop', async () => {
    const client = fakeClient([
      toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(10, 5)),
      textMessage('done.', usage(10, 5)),
    ]);
    await runAgent({
      skill,
      context: { note: FAMILY_SECRET },
      tools: [profileTool],
      client,
      maxSteps: 3,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
    });

    const systems = systemsFrom(client);
    expect(systems).toHaveLength(2);
    // A prefix that differs by one byte between steps is re-processed at full
    // price on every round-trip — the exact cost this breakpoint exists to avoid.
    expect(JSON.stringify(systems[1])).toBe(JSON.stringify(systems[0]));
  });

  it('applies the same breakpoint on the streaming path', async () => {
    const client = fakeStreamingClient([
      { chunks: ['ok.'], final: textMessage('ok.', usage(10, 5)) },
    ]);
    await runAgentStreaming({
      skill,
      context: { note: FAMILY_SECRET },
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
      onTextDelta: () => {},
      onTurnReset: () => {},
    });

    expect(systemsFrom(client)[0]).toEqual([
      {
        type: 'text',
        text: skill.instructions,
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
    expect(JSON.stringify(systemsFrom(client)[0])).not.toContain(FAMILY_SECRET);
  });

  it('keeps the tools+system prefix identical across two families', async () => {
    const run = async (note: string) => {
      const client = fakeClient([textMessage('ok.', usage(10, 5))]);
      await runAgent({
        skill,
        context: { note, today: note === FAMILY_SECRET ? '2026-11-10' : '2026-03-01' },
        tools: [profileTool],
        client,
        maxSteps: 2,
        toolContext: { familyId: note === FAMILY_SECRET ? 'fam-a' : 'fam-b', actor: 'run-1' },
        guardDeps: guardDeps().deps,
      });
      const createMock = client.messages.create as unknown as {
        mock: { calls: Array<[{ tools: unknown; system: unknown; messages: unknown }]> };
      };
      const req = createMock.mock.calls[0]?.[0];
      return { tools: JSON.stringify(req?.tools), system: JSON.stringify(req?.system), req };
    };
    const a = await run(FAMILY_SECRET);
    const b = await run('a different household');
    expect(a.tools).toBe(b.tools);
    expect(a.system).toBe(b.system);
    expect(a.system).not.toContain(FAMILY_SECRET);
    expect(b.system).not.toContain('a different household');
  });
});

describe('lane fields on the wire', () => {
  /** The request body the loop actually handed the SDK on its first turn. */
  function firstRequest(client: AgentClient): Record<string, unknown> {
    const create = client.messages.create as unknown as Mock;
    const first = create.mock.calls[0];
    if (!first) throw new Error('the loop made no request');
    return first[0] as Record<string, unknown>;
  }

  async function runWithTask(task: Skill['meta']['task']): Promise<Record<string, unknown>> {
    const client = fakeClient([textMessage('ok.', usage(10, 5))]);
    await runAgent({
      skill: { ...skill, meta: { ...skill.meta, task, tools: [] } },
      context: {},
      tools: [],
      client,
      maxSteps: 1,
      toolContext: { familyId: 'fam-1', actor: 'run-1' },
      guardDeps: guardDeps().deps,
    });
    return firstRequest(client);
  }

  it('sends the reasoning lane its thinking mode and effort', async () => {
    // Without this the `...lane` spread could silently collapse to {model} and
    // every other test here would still pass — the effort would just never ship.
    const req = await runWithTask('converse');
    expect(req.model).toBe('claude-sonnet-5-5');
    expect(req.thinking).toEqual({ type: 'adaptive' });
    expect(req.output_config).toEqual({ effort: 'high' });
  });

  it('sends the phone-call lane with thinking off', async () => {
    // Haiku 5.5 thinks by default. On `speak` time to first token is the whole
    // experience, so the lane's explicit `disabled` is load-bearing.
    const req = await runWithTask('speak');
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.thinking).toEqual({ type: 'disabled' });
    expect(req.output_config).toEqual({ effort: 'medium' });
  });
});

/**
 * VIL-893. Past a size, the API cannot compile the grammar for a request's strict tools and
 * refuses the whole request with a 400 before the model runs. The step goes once more with the
 * same tools, not strict; `invokeTool` still parses every argument against its Zod schema.
 */
describe('a grammar too large for strict tools (VIL-893)', () => {
  /** What the SDK throws for that response, built the way the SDK builds it. */
  const grammarRefusal = () =>
    APIError.generate(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message:
            'The compiled grammar is too large. Simplify your tool schemas or reduce the number of strict tools.',
        },
      },
      undefined,
      {},
    );
  type Sent = { tools?: Array<{ name: string; strict?: boolean }> };
  const strictIn = (params: Sent) => (params.tools ?? []).some((t) => t.strict === true);
  const run = (client: AgentClient, strictTools?: boolean) =>
    runAgent({
      skill,
      context: {},
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: guardDeps().deps,
      ...(strictTools === undefined ? {} : { strictTools }),
    });
  /** Refuses every request that carries a strict tool, and answers the script otherwise. */
  function grammarLimited(script: Anthropic.Message[]) {
    let next = 0;
    const create = vi.fn(async (params: Sent) => {
      if (strictIn(params)) throw grammarRefusal();
      const message = script[next];
      next += 1;
      if (!message) throw new Error('grammarLimited: script exhausted');
      return message;
    });
    return { client: { messages: { create } } as unknown as AgentClient, create };
  }
  const loosened = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('agent_tools_loosened'));

  it('sends the refused step once more without strict and answers, with one log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, create } = grammarLimited([textMessage('done', usage(10, 2))]);
    const result = await run(client);
    expect(result.answer).toBe('done');
    expect(create).toHaveBeenCalledTimes(2);
    const [first, second] = create.mock.calls.map((c) => c[0] as Sent);
    expect(strictIn(first as Sent)).toBe(true);
    expect(strictIn(second as Sent)).toBe(false);
    expect(second?.tools?.map((t) => t.name)).toEqual(first?.tools?.map((t) => t.name));
    expect(loosened(warn).map((line) => JSON.parse(line))).toEqual([
      { event: 'agent_tools_loosened', task: 'converse', step: 1, tools: 1 },
    ]);
    warn.mockRestore();
  });

  it('stays loose for the rest of the run: the tool step and the answer each go once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, create } = grammarLimited([
      toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(10, 5)),
      textMessage('five months', usage(20, 4)),
    ]);
    const result = await run(client);
    expect(result).toMatchObject({ answer: 'five months', steps: 2 });
    expect(create.mock.calls.map((c) => strictIn(c[0] as Sent))).toEqual([true, false, false]);
    expect(loosened(warn)).toHaveLength(1);
    warn.mockRestore();
  });

  it('any other 400 is thrown as before, with no second request', async () => {
    const create = vi.fn(async () => {
      throw APIError.generate(
        400,
        { type: 'error', error: { type: 'invalid_request_error', message: 'messages: bad role' } },
        undefined,
        {},
      );
    });
    await expect(run({ messages: { create } } as unknown as AgentClient)).rejects.toThrow(
      'bad role',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a 5xx', 500],
    ['a stream error with no status', undefined],
  ])('%s is not loosened, even when its text names the grammar', async (_name, status) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const create = vi.fn(async () => {
      throw Object.assign(new Error('The compiled grammar is too large.'), { status });
    });
    await expect(run({ messages: { create } } as unknown as AgentClient)).rejects.toThrow(
      'compiled grammar is too large',
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(loosened(warn)).toEqual([]);
    warn.mockRestore();
  });

  it('loosens once per run: a grammar refusal after that is thrown, not resent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const create = vi.fn(async (params: Sent) => {
      calls += 1;
      if (strictIn(params) || calls === 3) throw grammarRefusal();
      return toolUseMessage('tu-1', 'get_child_profile', { childId: 'kid-1' }, usage(10, 5));
    });
    await expect(run({ messages: { create } } as unknown as AgentClient)).rejects.toThrow(
      'compiled grammar is too large',
    );
    expect(create.mock.calls.map((c) => strictIn(c[0] as Sent))).toEqual([true, false, false]);
    expect(loosened(warn)).toHaveLength(1);
    warn.mockRestore();
  });

  it('a run that already sent no strict tools does not send the same request twice', async () => {
    const create = vi.fn(async () => {
      throw grammarRefusal();
    });
    await expect(run({ messages: { create } } as unknown as AgentClient, false)).rejects.toThrow(
      'compiled grammar is too large',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('a run that sends no strict tools is never refused for its grammar (positive control)', async () => {
    const { client, create } = grammarLimited([textMessage('done', usage(10, 2))]);
    expect((await run(client, false)).answer).toBe('done');
    expect(create).toHaveBeenCalledTimes(1);
  });

  describe('streamed', () => {
    const refusedStream = () => ({
      // biome-ignore lint/correctness/useYield: the request is refused before any event.
      async *[Symbol.asyncIterator]() {
        throw grammarRefusal();
      },
      finalMessage: async () => {
        throw grammarRefusal();
      },
    });
    const runStreaming = (client: AgentClient, deltas: string[]) =>
      runAgentStreaming({
        skill,
        context: {},
        tools: [profileTool],
        client,
        maxSteps: 5,
        toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
        guardDeps: guardDeps().deps,
        onTextDelta: (d) => deltas.push(d),
        onTurnReset: () => {},
      });

    it('streams the step once more without strict; the parent sees one answer', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stream = vi.fn((params: Sent) =>
        strictIn(params)
          ? refusedStream()
          : fakeStream(['five ', 'months'], textMessage('five months', usage(10, 3))),
      );
      const deltas: string[] = [];
      const result = await runStreaming({ messages: { stream } } as unknown as AgentClient, deltas);
      expect(result.answer).toBe('five months');
      expect(deltas).toEqual(['five ', 'months']);
      expect(stream.mock.calls.map((c) => strictIn(c[0] as Sent))).toEqual([true, false]);
      expect(loosened(warn)).toHaveLength(1);
      warn.mockRestore();
    });

    it('a step that already streamed text is never sent again', async () => {
      const stream = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'five ' },
          } as Anthropic.MessageStreamEvent;
          throw grammarRefusal();
        },
        finalMessage: async () => {
          throw grammarRefusal();
        },
      }));
      const deltas: string[] = [];
      await expect(
        runStreaming({ messages: { stream } } as unknown as AgentClient, deltas),
      ).rejects.toThrow('compiled grammar is too large');
      expect(stream).toHaveBeenCalledTimes(1);
      expect(deltas).toEqual(['five ']);
    });
  });
});

describe('runAgent read-only steps (E7)', () => {
  const twoSkill: Skill = {
    meta: { name: 'two-reads', whenToUse: 'x', task: 'converse', tools: ['read_a', 'read_b'] },
    instructions: 'x',
  };

  function twoCalls(): Anthropic.Message {
    return {
      id: 'msg-two',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: 'tool_use',
      stop_sequence: null,
      content: [
        { type: 'tool_use', id: 'tu-a', name: 'read_a', input: {} } as Anthropic.ToolUseBlock,
        { type: 'tool_use', id: 'tu-b', name: 'read_b', input: {} } as Anthropic.ToolUseBlock,
      ],
      usage: usage(100, 20),
    };
  }

  function slowRead(name: string, ms: number, log: string[], readOnly: boolean) {
    return defineTool({
      name,
      description: name,
      monetary: false,
      touchesChildContent: false,
      ...(readOnly ? { readOnly: true } : {}),
      inputSchema: z.object({}),
      handler: async () => {
        log.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        log.push(`end ${name}`);
        return { name };
      },
    });
  }

  async function run(readOnly: boolean) {
    const log: string[] = [];
    const client = fakeClient([twoCalls(), textMessage('done', usage(120, 5))]);
    const result = await runAgent({
      skill: twoSkill,
      context: {},
      tools: [slowRead('read_a', 30, log, readOnly), slowRead('read_b', 5, log, readOnly)],
      client,
      maxSteps: 3,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: guardDeps().deps,
    });
    const second = vi.mocked(client.messages.create).mock.calls[1]?.[0] as {
      messages: Anthropic.MessageParam[];
    };
    const results = second.messages.at(-1)?.content as Anthropic.ToolResultBlockParam[];
    return { log, result, ids: results.map((r) => r.tool_use_id) };
  }

  it('runs a step of read-only calls at once, results in the model order', async () => {
    const { log, result, ids } = await run(true);
    expect(log.slice(0, 2)).toEqual(['start read_a', 'start read_b']);
    expect(ids).toEqual(['tu-a', 'tu-b']);
    expect(result.answer).toBe('done');
  });

  it('keeps calls in order when a tool does not declare readOnly', async () => {
    const { log, ids } = await run(false);
    expect(log).toEqual(['start read_a', 'end read_a', 'start read_b', 'end read_b']);
    expect(ids).toEqual(['tu-a', 'tu-b']);
  });
});

describe('runAgent answerStream (VIL-952 first bubble early)', () => {
  it('streams each step, resets after a tool step, and returns the same answer', async () => {
    const client = fakeStreamingClient([
      {
        chunks: ['let me ', 'check'],
        final: textAndToolUseMessage(
          'let me check',
          'tu-1',
          'get_child_profile',
          { childId: 'kid-1' },
          usage(100, 20),
        ),
      },
      {
        chunks: ['Swim is Tue 6pm.', '\n\n', 'Want the page?'],
        final: textMessage('Swim is Tue 6pm.\n\nWant the page?', usage(120, 30)),
      },
    ]);
    const { deps } = guardDeps();
    const seen: string[] = [];
    let resets = 0;
    const result = await runAgent({
      skill,
      context: { question: 'swim?' },
      tools: [profileTool],
      client,
      maxSteps: 5,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      answerStream: {
        onText: (text) => seen.push(text),
        onReset: () => {
          resets += 1;
          seen.push('<reset>');
        },
      },
    });
    expect(result.answer).toBe('Swim is Tue 6pm.\n\nWant the page?');
    expect(resets).toBe(1);
    expect(seen).toEqual([
      'let me ',
      'let me check',
      '<reset>',
      'Swim is Tue 6pm.',
      'Swim is Tue 6pm.\n\n',
      'Swim is Tue 6pm.\n\nWant the page?',
    ]);
  });

  it('never resends a step that already streamed text', async () => {
    const final = textMessage('x', usage(1, 1));
    let calls = 0;
    const client = {
      messages: {
        stream: vi.fn(() => {
          calls += 1;
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'Hi' },
              };
              throw Object.assign(new Error('grammar too large'), { status: 400 });
            },
            finalMessage: async () => final,
          };
        }),
      },
    } as unknown as AgentClient;
    const { deps } = guardDeps();
    await expect(
      runAgent({
        skill,
        context: {},
        tools: [profileTool],
        client,
        maxSteps: 2,
        toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
        guardDeps: deps,
        answerStream: { onText: () => {}, onReset: () => {} },
      }),
    ).rejects.toThrow('grammar too large');
    expect(calls).toBe(1);
  });

  it('hands a finished one-paragraph step to onAnswer', async () => {
    const client = fakeStreamingClient([
      {
        chunks: ['Swim is Tue 6pm.'],
        final: textMessage('Swim is Tue 6pm.', usage(10, 4)),
      },
    ]);
    const { deps } = guardDeps();
    let answer = '';
    const result = await runAgent({
      skill,
      context: { question: 'swim?' },
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
      answerStream: {
        onText: () => {},
        onReset: () => {},
        onAnswer: (text) => {
          answer = text;
        },
      },
    });
    expect(result.answer).toBe('Swim is Tue 6pm.');
    expect(answer).toBe('Swim is Tue 6pm.');
  });

  it('is plain create when answerStream is omitted', async () => {
    const client = fakeClient([textMessage('ok', usage(1, 1))]);
    const { deps } = guardDeps();
    const result = await runAgent({
      skill,
      context: {},
      tools: [profileTool],
      client,
      maxSteps: 2,
      toolContext: { familyId: 'fam-1', actor: 'agent-run-1' },
      guardDeps: deps,
    });
    expect(result.answer).toBe('ok');
  });
});
