import { describe, expect, it } from 'vitest';
import { weekReadNeeded } from './week-gate';

describe('weekReadNeeded (VIL-952)', () => {
  it.each([
    "What's on my list today",
    'What about today',
    "what's on today",
    'are we free saturday morning?',
    'does that fit around nap?',
    'does it clash with swim?',
    'Just paid',
    'I signed up for the Thursday one',
    "what's on our calendar this week",
    'is my week busy?',
    "qu'est-ce qu'il y a sur mon calendrier aujourd'hui?",
    'on est libres samedi?',
    '我们周六有空吗',
    '今天的日程是什么',
  ])('reads the week for %j', (text) => {
    expect(weekReadNeeded(text)).toBe(true);
  });

  it.each([
    "How's the weather today",
    "can we take Sebby to the park today? how's the weather",
    'is Saturday a good day for the park with Sebby? how is the weather',
    "is the Georgetown library open today? it's a holiday i think",
    'ok thanks that works',
    'when does Toronto winter swim registration open?',
    'weather saturday?',
    "what's on today at the library for toddlers?",
    'quel temps fait-il samedi?',
    '今天天气怎么样',
    '',
  ])('leaves the week out for %j', (text) => {
    expect(weekReadNeeded(text)).toBe(false);
  });
});
