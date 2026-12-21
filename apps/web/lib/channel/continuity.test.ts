import { describe, expect, it } from 'vitest';
import { friendVoiceContext, turnsFromTranscript } from '~/lib/channel/intake/friend-voice';
import { sendTexts } from '~/lib/channel/outbound-transport';
import { sendAfterEarlier } from '~/lib/channel/router/side-turn';
import type { SideReply } from '~/lib/channel/router/side-turn';

describe('outbound order', () => {
  it('sends bubbles in sequence, each one finishing before the next starts', async () => {
    const events: string[] = [];
    const out = await sendTexts({
      texts: ['first', 'second', 'third'],
      setKey: null,
      send: async (text) => {
        events.push(`start:${text}`);
        await Promise.resolve();
        events.push(`end:${text}`);
        return text;
      },
      record: async () => {},
    });
    expect(out.status).toBe('sent');
    expect(events).toEqual([
      'start:first',
      'end:first',
      'start:second',
      'end:second',
      'start:third',
      'end:third',
    ]);
  });

  it('a later turn does not send before the earlier one finishes', async () => {
    let release = () => {};
    const earlier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];
    const send = sendAfterEarlier(earlier, async (_reply: SideReply) => {
      events.push('later');
      return 'later-id';
    });
    let settled = false;
    const pending = send({} as SideReply).then((id) => {
      settled = true;
      return id;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(events).toEqual([]);
    events.push('earlier-finished');
    release();
    await expect(pending).resolves.toBe('later-id');
    expect(events).toEqual(['earlier-finished', 'later']);
  });
});

describe('onboarding context', () => {
  it('carries the prior exchange into the next turn', () => {
    const recentTurns = turnsFromTranscript([
      { direction: 'out', body: 'Which city are you in, and how old are your kids?' },
      { direction: 'in', body: 'Is this service free?' },
      {
        direction: 'out',
        body: 'Texting here is free. Which city are you in, and how old are your kids?',
      },
      { direction: 'in', body: 'Toronto, 6 and 9' },
    ]);
    const context = friendVoiceContext({
      step: 'kids_names',
      language: 'en',
      address: 'tu',
      introduce: false,
      parentWords: 'Toronto, 6 and 9',
      recentTurns,
      placeLabel: 'Toronto',
      agesLabel: '6 and 9',
      ageMonths: [],
      findLines: [],
      listKind: 'none',
      activity: null,
      day: null,
      parentName: null,
    }) as { recentTurns: Array<{ role: string; body: string }> };
    expect(context.recentTurns.map((turn) => turn.body)).toEqual([
      'Which city are you in, and how old are your kids?',
      'Is this service free?',
      'Texting here is free. Which city are you in, and how old are your kids?',
      'Toronto, 6 and 9',
    ]);
    expect(context.recentTurns.map((turn) => turn.role)).toEqual([
      'hale',
      'parent',
      'hale',
      'parent',
    ]);
  });
});
