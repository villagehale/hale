import type Anthropic from '@anthropic-ai/sdk';
import { APIError } from '@anthropic-ai/sdk';
import { type AgentClient, type RegisteredTool, runAgent } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  noteCapabilityCorrectionTool,
  noteCapabilityDeclinedTool,
} from '~/lib/channel/capabilities/tools';
import { searchVillageTool } from '~/lib/coach/tools';
import { loadCronSkill } from '~/lib/cron/skill';
import { shareExperienceCardTool } from './experience-card-tool';
import { leaveGroupChatTool } from './group-leave-tool';
import { searchMemoryTool } from './memory-search-tool';
import { reactToParentMessageTool } from './reaction-tool';
import { readEmailTool } from './read-email-tool';
import { buildChannelCoachTools } from './tools';
import { replyAsVoiceMemoTool } from './voice-memo-tool';

/**
 * VIL-893. Every tool the 1:1 coach can offer, lit at once, through the real agent loop. On
 * Dec 1 the API refused the coach's request with a 400 ("The compiled grammar is too large")
 * because the tools went strict, and every 1:1 reply was the failure apology. The fake refuses
 * any request that carries a strict tool, which is stricter than the real limit. The coach now
 * sends its tools loose; the loose retry carries any lane that still asks for strict.
 */
describe('the coach with every tool lit (VIL-893)', () => {
  const allTools = (): RegisteredTool[] => [
    ...buildChannelCoachTools({
      familyId: 'f',
      familyCountry: 'CA',
      reader: {} as never,
      draftPort: {} as never,
      villageTool: searchVillageTool({} as never),
      activity: { reader: {} as never, finder: {} as never },
      spots: {
        fetchBody: {} as never,
        reader: {} as never,
        watchConsentGranted: {} as never,
        readClassAvailability: {} as never,
        parentWords: '',
        linksThisTurn: () => [],
      },
      onOffer: () => {},
      onShare: () => {},
      onPromise: () => {},
      onWatch: () => {},
      now: new Date('2026-12-01T12:00:00.000Z'),
    }),
    // What the runtime adds per turn when each feature is lit (runtime.ts).
    shareExperienceCardTool({ links: () => [], onCard: () => {} }),
    replyAsVoiceMemoTool({ onChoose: () => {} }),
    reactToParentMessageTool({ onReact: () => {} }),
    leaveGroupChatTool({ memberWords: '', onLeave: () => {} }),
    noteCapabilityDeclinedTool({ dark: ['sign_up'], onDeclined: () => {} }),
    noteCapabilityCorrectionTool({ owed: ['sign_up'], onCorrected: () => {} }),
    readEmailTool(async () => {
      throw new Error('not read in this test');
    }),
    searchMemoryTool({
      database: {} as never,
      familyId: 'f',
      parentUserId: 'p',
      now: new Date('2026-12-01T12:00:00.000Z'),
    }),
  ];
  type Sent = { tools?: Array<{ name: string; strict?: boolean }> };
  const strictIn = (params: Sent) => (params.tools ?? []).some((t) => t.strict === true);
  const answer: Anthropic.Message = {
    id: 'msg-1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content: [{ type: 'text', text: 'Swim moved to Tuesday.', citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 100,
      output_tokens: 8,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: null,
      service_tier: null,
    },
  } as Anthropic.Message;
  function grammarLimited() {
    const create = vi.fn(async (params: Sent) => {
      if (strictIn(params)) {
        throw APIError.generate(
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
      }
      return answer;
    });
    return { client: { messages: { create } } as unknown as AgentClient, create };
  }
  async function coachRun(client: AgentClient, strictTools?: boolean) {
    const base = await loadCronSkill('coach-channel-sms');
    const tools = allTools();
    const skill = { ...base, meta: { ...base.meta, tools: tools.map((t) => t.name) } };
    const result = await runAgent({
      skill,
      context: { question: 'move swim to tuesday' },
      tools,
      client,
      maxSteps: 3,
      toolContext: { familyId: 'f', actor: 'p' },
      guardDeps: { async writeAudit() {} },
      ...(strictTools === undefined ? {} : { strictTools }),
    });
    return { result, offered: tools.length, listedBySkill: base.meta.tools.length };
  }

  it('as the coach sends it (no strict tools), the turn answers in one request', async () => {
    const { client, create } = grammarLimited();
    const { result, offered, listedBySkill } = await coachRun(client, false);
    expect(result.answer).toBe('Swim moved to Tuesday.');
    expect(create).toHaveBeenCalledTimes(1);
    const sent = create.mock.calls[0]?.[0] as Sent;
    expect(sent.tools).toHaveLength(offered);
    expect(strictIn(sent)).toBe(false);
    // The whole lit set, more than the skill file names on its own.
    expect(offered).toBeGreaterThan(listedBySkill);
  });

  it('a lane that still asks for strict gets one loose retry and answers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, create } = grammarLimited();
    const { result } = await coachRun(client);
    expect(result.answer).toBe('Swim moved to Tuesday.');
    expect(create.mock.calls.map((c) => strictIn(c[0] as Sent))).toEqual([true, false]);
    warn.mockRestore();
  });
});
