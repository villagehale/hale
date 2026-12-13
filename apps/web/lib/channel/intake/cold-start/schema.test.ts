import { resetPlanV2ForTests } from '@hale/flags';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import { friendVoiceContext, onboardingReplySchemaForTurn } from '../friend-voice';
import type { FriendVoiceInput } from '../friend-voice';

afterEach(() => {
  resetPlanV2ForTests();
  vi.unstubAllEnvs();
});

const turn = {
  step: 'place',
  language: null,
  address: 'tu',
  introduce: true,
  parentWords: '多伦多',
  recentTurns: [],
  placeLabel: null,
  agesLabel: null,
  ageMonths: [],
  findLines: [],
  listKind: 'none',
  activity: null,
  day: null,
  parentName: null,
} satisfies FriendVoiceInput;

describe('cold start city field', () => {
  it('names the English table city only while the city-ages flag is on', async () => {
    const off = await onboardingReplySchemaForTurn();
    expect(off.properties.city).not.toHaveProperty('description');

    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
    const on = await onboardingReplySchemaForTurn();
    const city = on.properties.city as { description?: string };
    expect(city.description).toMatch(/Montréal/);
    expect(city.description).toMatch(/多伦多/);
    expect(city.description).toMatch(/Toronto/);
    const region = on.properties.region as { description?: string };
    expect(region.description).toMatch(/Ontario/);
    expect(region.description).toMatch(/Kentucky/);
  });

  it('tells the model a bare shared name is ambiguous', async () => {
    const skill = await loadCronSkill('cold-start-week');
    expect(skill.instructions).toMatch(/多伦多 is Toronto/);
    expect(skill.instructions).toMatch(/placeAmbiguous/);
    expect(skill.instructions).toMatch(/London, Toronto, Halifax and Kingston/);

    const facts = (input: FriendVoiceInput) =>
      (friendVoiceContext(input) as { facts: Record<string, unknown> }).facts;
    expect(facts(turn)).not.toHaveProperty('placeAmbiguous');
    expect(facts({ ...turn, placeAmbiguous: true }).placeAmbiguous).toBe(true);
  });
});
