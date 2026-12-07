import type { Database } from '@hale/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { considerLinqReply } from '~/lib/channel/linq/moments';
import {
  createLinqChat,
  findLinqDirectChat,
  markLinqChatRead,
  reactToLinqMessage,
  sendLinqChatMessage,
  startLinqTyping,
  stopLinqTyping,
} from '~/lib/channel/linq/transport';
import { CANARY_CHAT_ID_PREFIX, CANARY_PHONE_E164 } from './config';
import { gateDeploymentField, gateDeploymentIdFor, gateDeploymentUnset } from './probe';
import { CANARY_SID_PREFIX } from './run';

/**
 * A coach-path probe must not call Linq. The chat id is not a Linq chat, so
 * typing, mark-read, and the send all come back 1005 and no reply is recorded.
 * The same calls for any other chat, and for a probe chat while the flag is
 * off, still go to Linq. Message text is not a marker: a parent who quotes
 * the probe number is a real send.
 */

const API_KEY = 'linq_test_key_not_a_secret';
const PROBE_CHAT = `${CANARY_CHAT_ID_PREFIX}${CANARY_SID_PREFIX}2026-12-03T12:00:00.000Z`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function linqFetch() {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ message: { id: 'msg-out' } }, { status: 201 }),
  );
}

describe('Linq calls on a canary probe', () => {
  it('sends, types, and marks read on a probe chat without calling Linq', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = linqFetch();

    const sent = await sendLinqChatMessage({
      chatId: PROBE_CHAT,
      text: 'EarlyON is 5 to 7 at Acton.',
      fetch: fetchMock,
    });
    const typing = await startLinqTyping({ chatId: PROBE_CHAT, fetch: fetchMock });
    const stopped = await stopLinqTyping({ chatId: PROBE_CHAT, fetch: fetchMock });
    const read = await markLinqChatRead({ chatId: PROBE_CHAT, fetch: fetchMock });
    const reaction = await reactToLinqMessage({
      messageId: `${CANARY_SID_PREFIX}2026-12-03T12:00:00.000Z`,
      operation: 'add',
      type: 'like',
      fetch: fetchMock,
    });

    expect(sent.providerMessageId).toBeTruthy();
    expect(typing).toEqual({ status: 'accepted' });
    expect(stopped).toEqual({ status: 'accepted' });
    expect(read).toEqual({ status: 'accepted' });
    expect(reaction).toEqual({ accepted: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not open or look up a chat with the probe number', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = linqFetch();

    const opened = await createLinqChat({
      from: '+14165550100',
      to: [CANARY_PHONE_E164],
      text: 'EarlyON is 5 to 7 at Acton.',
      fetch: fetchMock,
    });
    const found = await findLinqDirectChat({
      from: '+14165550100',
      to: CANARY_PHONE_E164,
      fetch: fetchMock,
    });

    expect(opened.chatId.startsWith(CANARY_CHAT_ID_PREFIX)).toBe(true);
    expect(opened.providerMessageId).toBeTruthy();
    expect(found).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still calls Linq for a probe chat while the flag is off', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'false');
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = linqFetch();

    await sendLinqChatMessage({ chatId: PROBE_CHAT, text: 'hi', fetch: fetchMock });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('api.linqapp.com');
  });

  it('still calls Linq for a real chat, including one whose text quotes the probe number', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = linqFetch();

    await sendLinqChatMessage({
      chatId: 'chat-real',
      text: `the probe number is ${CANARY_PHONE_E164}`,
      fetch: fetchMock,
    });
    await markLinqChatRead({ chatId: 'chat-real', fetch: fetchMock });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('api.linqapp.com'))).toBe(
      true,
    );
  });
});

describe('considerLinqReply on a probe chat', () => {
  const route = {
    channel: 'imessage' as const,
    to: CANARY_PHONE_E164,
    chatId: PROBE_CHAT,
    replyToMessageId: `${CANARY_SID_PREFIX}2026-12-03T12:00:00.000Z`,
    service: 'iMessage' as const,
  };

  function args(fetchMock: typeof fetch) {
    return {
      route,
      inboundBody: 'CANARY',
      outboundBody: 'EarlyON is 5 to 7 at Acton.',
      templateKey: null,
      familyId: '11111111-1111-4111-8111-111111111111',
      parentUserId: '22222222-2222-4222-8222-222222222222',
      now: new Date('2026-12-03T12:00:00.000Z'),
      fetch: fetchMock,
      reaction: {
        kind: 'alone' as const,
        reaction: { type: 'like' as const },
        standsFor: 'EarlyON is 5 to 7 at Acton.',
      },
    };
  }

  it('does not tap back a probe chat while the coach path is on', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = linqFetch();

    await expect(considerLinqReply({} as Database, args(fetchMock))).resolves.toEqual({
      handled: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still considers a moment on that chat while the flag is off', async () => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'false');
    vi.stubEnv('LINQ_API_KEY', API_KEY);
    const fetchMock = linqFetch();

    await considerLinqReply({} as Database, args(fetchMock)).catch(() => undefined);

    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('prod-gate claim tag', () => {
  it('tags a prod-gate message id with this deployment, and nothing else', () => {
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', ' dpl_candidate ');

    expect(gateDeploymentIdFor('hale-prod-gate-abc')).toBe('dpl_candidate');
    expect(gateDeploymentIdFor('hale-canary-abc')).toBeNull();
    expect(gateDeploymentIdFor('SM123')).toBeNull();
    expect(gateDeploymentField('hale-prod-gate-abc')).toEqual({
      gate_deployment_id: 'dpl_candidate',
    });
    expect(gateDeploymentField('SM123')).toEqual({});
    expect(gateDeploymentUnset('hale-prod-gate-abc')).toBe(false);

    vi.stubEnv('VERCEL_DEPLOYMENT_ID', ' ');
    expect(gateDeploymentIdFor('hale-prod-gate-abc')).toBeNull();
    expect(gateDeploymentUnset('hale-prod-gate-abc')).toBe(true);
    expect(gateDeploymentUnset('SM123')).toBe(false);
    expect(gateDeploymentUnset('hale-canary-abc')).toBe(false);
  });
});
