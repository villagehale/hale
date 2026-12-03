import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import {
  type AlreadyInReading,
  acceptStopReply,
  createAlreadyInReader,
  watchesToStop,
} from './already-in';

const ARMED = new Set(['swim', 'camp']);

function reading(over: Partial<AlreadyInReading> = {}): AlreadyInReading {
  return { alreadyIn: true, watchIds: ['swim'], reply: 'Stopped.', ...over };
}

describe('watchesToStop', () => {
  it('keeps only armed ids the read named', () => {
    expect(watchesToStop(ARMED, reading({ watchIds: ['swim', 'swim', 'nope'] }))).toEqual(['swim']);
  });

  it('stops nothing when the read says this is not a registration', () => {
    expect(watchesToStop(ARMED, reading({ alreadyIn: false, watchIds: ['swim'] }))).toEqual([]);
  });

  it('stops nothing when the read failed', () => {
    expect(watchesToStop(ARMED, null)).toEqual([]);
  });

  it('stops nothing when every id is one this family does not have armed', () => {
    expect(watchesToStop(ARMED, reading({ watchIds: ['nope'] }))).toEqual([]);
  });
});

describe('acceptStopReply', () => {
  it('keeps a short statement', () => {
    expect(acceptStopReply('That one is done.\nI stopped the reminder.')).toBe(
      'That one is done.\nI stopped the reminder.',
    );
  });

  it('drops a question, a link, and an empty line', () => {
    expect(acceptStopReply('Want me to cancel the reminder?')).toBeNull();
    expect(acceptStopReply('Stopped.\nhttps://example.com/register')).toBeNull();
    expect(acceptStopReply('Stopped.\nmilton.ca/register')).toBeNull();
    expect(acceptStopReply('  ')).toBeNull();
  });
});

describe('createAlreadyInReader', () => {
  it('loads the registration-already-in skill by name', async () => {
    const skill = await loadCronSkill('registration-already-in');
    expect(skill.meta.name).toBe('registration-already-in');
    expect(skill.meta.task).toBe('screen');
  });

  it('returns null when the model read throws, and does not throw', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const reader = createAlreadyInReader(() => {
      calls += 1;
      return {
        messages: {
          create: async () => {
            throw new Error('down');
          },
        },
      } as unknown as AgentClient;
    });

    await expect(
      reader.read({
        message: 'we already registered',
        watches: [{ id: 'swim', what: 'Toronto Winter 2027 swim lessons', opensAt: null }],
      }),
    ).resolves.toBeNull();
    expect(calls).toBe(2);
  });
});
