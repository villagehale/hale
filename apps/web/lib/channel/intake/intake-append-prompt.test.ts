import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { geminiRequestBody } from '../../../../../packages/agent/src/gemini-provider.mjs';
import {
  type FriendVoiceInput,
  createFriendVoiceComposer,
  friendVoiceContext,
  intakeComposerAppend,
} from './friend-voice';
import {
  intakeAppendPromptEnabled,
  intakeAppendPromptLogAfter,
  intakeChangedState,
} from './intake-append-prompt';

function blank(over: Partial<FriendVoiceInput> & Pick<FriendVoiceInput, 'step'>): FriendVoiceInput {
  return {
    language: 'en',
    address: 'tu',
    introduce: false,
    parentWords: 'hi',
    recentTurns: [],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...over,
  };
}

function toolReply(reply: string): Anthropic.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'test',
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
    content: [{ type: 'tool_use', id: 'toolu_test', name: 'reply', input: { reply } }],
  } as Anthropic.Message;
}

function recordingComposer(reply: string) {
  const sent: Anthropic.MessageCreateParams[] = [];
  const next = async (request: unknown) => {
    sent.push(request as Anthropic.MessageCreateParams);
    return toolReply(reply);
  };
  const client = {
    messages: {
      create: next,
      stream: (request: unknown) => ({ finalMessage: () => next(request) }),
    },
  };
  return { sent, composer: createFriendVoiceComposer(client as never) };
}

beforeEach(() => {
  vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', undefined);
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', undefined);
  vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
  vi.stubEnv('HALE_LLM_NO_STREAM', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('INTAKE_APPEND_PROMPT_ENABLED', () => {
  it('stays off unless the value is exactly true', () => {
    expect(intakeAppendPromptEnabled()).toBe(false);
    vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', 'true\n');
    expect(intakeAppendPromptEnabled()).toBe(false);
    vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', 'TRUE');
    expect(intakeAppendPromptEnabled()).toBe(false);
    vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', 'true');
    expect(intakeAppendPromptEnabled()).toBe(true);
  });
});

describe('intake append prompt requests', () => {
  const firstTurn = blank({
    step: 'kids_names',
    parentWords: 'Maya and Leo',
    placeLabel: 'M5V',
    agesLabel: '4 and 7',
    ageMonths: [48, 84],
    findLines: ['Swim at the rec centre (ages 3-5) - Saturday 10:00'],
    recentTurns: [{ role: 'hale', body: 'What are their names?' }],
  });
  const secondTurn = blank({
    step: 'kids_names',
    parentWords: 'Maya is 4 and Leo is 7',
    placeLabel: 'M5V',
    agesLabel: '4 and 7',
    ageMonths: [48, 84],
    findLines: ['Story time at the library (all ages) - Tuesday 10:30'],
    recentTurns: [
      { role: 'hale', body: 'What are their names?' },
      { role: 'parent', body: 'Maya and Leo' },
      { role: 'hale', body: 'How old are Maya and Leo?' },
    ],
  });

  it('flag off sends the same single user JSON as before', async () => {
    const { sent, composer } = recordingComposer('How old are Maya and Leo?');
    await composer.compose(firstTurn);
    const request = sent[0];
    expect(request?.messages).toEqual([
      { role: 'user', content: JSON.stringify(friendVoiceContext(firstTurn)) },
    ]);
    expect(JSON.stringify(request?.system)).not.toContain('Earlier user messages are earlier');
    expect(composer.lastAppendRequest?.()).toBeNull();
    expect(intakeComposerAppend(firstTurn)).toEqual({
      priorMessages: [],
      userMessage: JSON.stringify(friendVoiceContext(firstTurn)),
      currentJson: JSON.stringify(friendVoiceContext(firstTurn)),
    });
  });

  it('flag on keeps the first turn as a prefix of the next turn', async () => {
    vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', 'true');
    const first = recordingComposer('How old are Maya and Leo?');
    await first.composer.compose(firstTurn);
    const firstRequest = first.sent[0];
    const recorded = first.composer.lastAppendRequest?.();
    expect(recorded).not.toBeNull();
    if (!recorded || !firstRequest) throw new Error('first compose recorded nothing');

    const log = intakeAppendPromptLogAfter({
      priorMessages: recorded.priorMessages,
      userMessage: recorded.userMessage,
      currentJson: recorded.currentJson,
      haleReply: 'How old are Maya and Leo?',
    });
    const second = recordingComposer('Thanks. What does Maya like to do?');
    await second.composer.compose({
      ...secondTurn,
      priorIntakePrompt: log.messages,
      priorIntakeState: log.lastStateJson,
    });
    const secondRequest = second.sent[0];
    expect(secondRequest?.messages?.slice(0, firstRequest.messages.length)).toEqual(
      firstRequest.messages,
    );
    expect(secondRequest?.messages?.at(-2)).toEqual({
      role: 'assistant',
      content: 'How old are Maya and Leo?',
    });

    const firstBody = (await geminiRequestBody(firstRequest as never)) as {
      contents: unknown[];
      tools: unknown;
      systemInstruction: unknown;
    };
    const secondBody = (await geminiRequestBody(secondRequest as never)) as {
      contents: unknown[];
      tools: unknown;
      systemInstruction: unknown;
    };
    expect(secondBody.contents.slice(0, firstBody.contents.length)).toEqual(firstBody.contents);
    expect(secondBody.tools).toEqual(firstBody.tools);
    expect(secondBody.systemInstruction).toEqual(firstBody.systemInstruction);

    const wired = JSON.stringify(secondBody);
    expect(wired).toContain('Swim at the rec centre (ages 3-5) - Saturday 10:00');
    expect(wired).toContain('Story time at the library (all ages) - Tuesday 10:30');
    expect(wired).toContain('Maya is 4 and Leo is 7');

    const secondInput = {
      ...secondTurn,
      priorIntakePrompt: log.messages,
      priorIntakeState: log.lastStateJson,
    };
    const append = intakeComposerAppend(secondInput);
    expect(append.priorMessages).toEqual(recorded.priorMessages.concat([
      { role: 'user', content: recorded.userMessage },
      { role: 'assistant', content: 'How old are Maya and Leo?' },
    ]));
    expect(append.userMessage).toBe(secondRequest?.messages?.at(-1)?.content);
  });

  it('names a disappeared field as null so the earlier value is not left standing', () => {
    const previous = friendVoiceContext(firstTurn);
    const current = friendVoiceContext(
      blank({
        step: 'kids_names',
        parentWords: 'Maya and Leo',
        placeLabel: 'M5V',
        agesLabel: '4 and 7',
        ageMonths: [48, 84],
        findLines: [],
      }),
    );
    const delta = intakeChangedState(previous, current);
    expect(delta.parentWords).toBe('Maya and Leo');
    expect((delta.facts as { findLines: unknown }).findLines).toEqual([]);
  });
});
