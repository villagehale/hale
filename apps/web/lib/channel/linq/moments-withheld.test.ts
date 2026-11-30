import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeDb } from '~/lib/channel/intake/fakes';
import { considerLinqReply } from './moments';

/**
 * VIL-815 · a medical answer or a safety reply goes as its own words. Every moment is lit
 * and every read would say yes, so whatever is asked here is asked of a crisis reply.
 */
const edit = vi.fn(async () => ({
  edit: { messageId: 'out-1', partIndex: 0, text: 'replaced' },
}));
const sticker = vi.fn(async () => ({ sticker: '🙌', sendReply: false }));
const effect = vi.fn(async () => ({
  effect: { type: 'screen' as const, name: 'confetti' as const },
}));
const wire = vi.fn(async () => Response.json({ message: { id: 'm' } }, { status: 201 }));

beforeEach(() => {
  for (const flag of ['LINQ_STICKERS_ENABLED', 'LINQ_EFFECTS_ENABLED', 'LINQ_MESSAGE_EDIT_ENABLED'])
    vi.stubEnv(flag, 'true');
  vi.stubEnv('LINQ_API_KEY', 'test-key');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function consider(
  withheld: 'medical_reply' | 'safety_reply' | undefined,
  reaction: 'the coach chose one' | 'word lists',
) {
  vi.stubEnv('LINQ_REACTIONS_ENABLED', reaction === 'word lists' ? 'false' : 'true');
  return considerLinqReply(makeFakeDb().db, {
    route: {
      channel: 'imessage',
      to: '+14165550142',
      chatId: 'chat-1',
      replyToMessageId: 'in-1',
    },
    inboundBody: 'thanks',
    outboundBody: 'anytime',
    templateKey: null,
    familyId: 'f1',
    parentUserId: 'p1',
    now: new Date('2026-11-30T12:00:00.000Z'),
    fetch: wire as unknown as typeof fetch,
    ...(withheld ? { withheld } : {}),
    reaction: { kind: 'alone', reaction: { type: 'like' }, standsFor: 'anytime' },
    edit: {
      decider: { decide: edit },
      candidates: [
        {
          messageId: 'out-1',
          partIndex: 0,
          text: 'see you at 4',
          sentAt: '2026-11-30T11:59:00.000Z',
          editsUsed: 0,
          channelMessageId: 'cm-1',
        },
      ],
      audience: 'direct',
      conversationId: 'conv-1',
    },
    sticker: { decider: { decide: sticker }, audience: 'direct', parentAttachments: [] },
    effect: { decider: { decide: effect }, audience: 'direct', timeZone: null, lastEffectAt: null },
  });
}

describe.each(['the coach chose one', 'word lists'] as const)('reactions: %s', (reaction) => {
  it.each(['medical_reply', 'safety_reply'] as const)(
    'a %s reaches no read and no wire',
    async (withheld) => {
      expect(await consider(withheld, reaction)).toEqual({ handled: false });
      expect(edit).not.toHaveBeenCalled();
      expect(sticker).not.toHaveBeenCalled();
      expect(effect).not.toHaveBeenCalled();
      expect(wire).not.toHaveBeenCalled();
      expect(console.info).toHaveBeenCalledWith(
        { reason: withheld },
        'linq moment: not considered',
      );
    },
  );

  it('any other reply does (positive control)', async () => {
    const moment = await consider(undefined, reaction);
    expect(moment.handled).toBe(true);
    expect(wire).toHaveBeenCalled();
  });
});
