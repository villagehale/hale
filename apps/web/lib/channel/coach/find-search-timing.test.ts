import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPosthogClientsForTests } from '~/lib/analytics/posthog-node';
import { decodeBatch, ours } from '~/lib/analytics/posthog-wire.testkit';
import { hashFamilyId } from '~/lib/analytics/server-capture';
import {
  COACH_FIND_SEARCH_TIMING_EVENT,
  type CoachFindSearchTiming,
  coachFindSearchTimingEvent,
  deliverCoachFindSearchTiming,
  recordCoachFindSearchTiming,
  resetCoachFindSearchTimingForTests,
} from './find-search-timing';

const FAMILY_ID = '11111111-1111-4111-8111-111111111111';
const TURN_ID = '22222222-2222-4222-8222-222222222222';

function timing(overrides: Partial<CoachFindSearchTiming> = {}): CoachFindSearchTiming {
  return {
    familyId: FAMILY_ID,
    turnId: TURN_ID,
    searchVillageMs: 18_400,
    toOfferMs: 17_250,
    earlySearchUsed: false,
    searchWallFired: true,
    model: 'claude-sonnet-5-5',
    provider: 'anthropic',
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', 'https://ph.example.com');
  vi.stubEnv('POSTHOG_HOST', '');
  vi.stubEnv('POSTHOG_ID_SALT', 'test-salt');
  resetPosthogClientsForTests();
  resetCoachFindSearchTimingForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('coach_find_search_timing', () => {
  it('names the event and keeps only the hashed ids and the durations', () => {
    const built = coachFindSearchTimingEvent(timing());
    const familyHash = hashFamilyId(FAMILY_ID);
    expect(built.event).toBe(COACH_FIND_SEARCH_TIMING_EVENT);
    expect(built.event).toBe('coach_find_search_timing');
    expect(built.distinctId).toBe(familyHash);
    expect(built.properties).toEqual({
      family_hash: familyHash,
      turn_hash: hashFamilyId(TURN_ID),
      search_village_ms: 18_400,
      to_offer_ms: 17_250,
      early_search_used: false,
      search_wall_fired: true,
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
    });
    expect(JSON.stringify(built)).not.toContain(FAMILY_ID);
    expect(JSON.stringify(built)).not.toContain(TURN_ID);
  });

  it('omits to_offer_ms when no activity.offered row was written, and a non-uuid turn', () => {
    const built = coachFindSearchTimingEvent(
      timing({ toOfferMs: null, turnId: 'not a channel message', earlySearchUsed: true }),
    );
    expect(built.properties).not.toHaveProperty('to_offer_ms');
    expect(built.properties).not.toHaveProperty('turn_hash');
    expect(built.properties.early_search_used).toBe(true);
    expect(JSON.stringify(built)).not.toContain('not a channel message');
  });

  it('posts one event and does not send the raw family or turn id', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await deliverCoachFindSearchTiming(timing());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    const body = decodeBatch(init);
    expect(body.events).toHaveLength(1);
    const sent = body.events[0];
    expect(sent?.event).toBe('coach_find_search_timing');
    expect(sent?.distinct_id).toBe(hashFamilyId(FAMILY_ID));
    expect(ours(sent?.properties ?? {})).toEqual(coachFindSearchTimingEvent(timing()).properties);
    expect(body.text).not.toContain(FAMILY_ID);
    expect(body.text).not.toContain(TURN_ID);
  });

  it('names a missing key once and does not throw or send', async () => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    resetPosthogClientsForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await deliverCoachFindSearchTiming(timing());
    await deliverCoachFindSearchTiming(timing({ searchVillageMs: 10 }));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('coach_find_search_timing');
  });

  it('returns before PostHog answers, and a failed send does not throw', async () => {
    const gate: { release: () => void } = { release: () => {} };
    let started = false;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          started = true;
          gate.release = () => resolve(new Response(null, { status: 200 }));
        }),
    );

    const startedAt = Date.now();
    recordCoachFindSearchTiming(timing());
    expect(Date.now() - startedAt).toBeLessThan(500);
    await vi.waitFor(() => expect(started).toBe(true));
    gate.release();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });
    resetPosthogClientsForTests();
    recordCoachFindSearchTiming(timing({ searchVillageMs: 20 }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('coach_find_search_timing failed');
    expect(logged).not.toContain(FAMILY_ID);
    expect(logged).not.toContain('network down');
  });
});
