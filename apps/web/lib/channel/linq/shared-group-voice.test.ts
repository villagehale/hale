import type { Database } from '@hale/db';
import { describe, expect, it } from 'vitest';
import { acceptSpoken, composeSharedGroupLine, parseSpoken } from './shared-group-voice';

/**
 * Preview, main 690f1994, chat preview-chat-eemf-jo-sam-1203.
 * Jo asked in a mixed-family group. The shared-group voice reached the answer
 * path, the model object failed the strict first-brace parse, nothing was sent,
 * and #ops was paged `shared_group_unwritten`. These are the shapes that parse
 * dropped, and a real decline, which must not be paged as a parse failure.
 */
const PARK = 'Saturday morning at the park, before the nap.';

describe('shared-group voice parse', () => {
  it('keeps an answer the strict schema used to drop', () => {
    expect(acceptSpoken({ send: true, line: PARK, language: 'en', reason: 'asked' }, 0)).toEqual({
      send: true,
      line: PARK,
    });
    expect(acceptSpoken({ send: 'true', text: PARK }, 0)).toEqual({ send: true, line: PARK });
    expect(
      acceptSpoken(
        { send: true, line: ['Saturday morning at the park.', 'Home before the nap.'] },
        0,
      ),
    ).toEqual({
      send: true,
      line: 'Saturday morning at the park.\nHome before the nap.',
    });
    expect(acceptSpoken({ send: true, question: 'Saturday morning at the park?' }, 0)).toEqual({
      send: true,
      line: 'Saturday morning at the park?',
    });
  });

  it('reads the real object when a brace inside the line, or a preamble, comes first', () => {
    expect(parseSpoken(`{"send": true, "line": "Use the {park} Saturday morning."}`, 0)).toEqual({
      send: true,
      line: 'Use the {park} Saturday morning.',
    });
    expect(
      parseSpoken(`note {not json} then {"send": true, "line": ${JSON.stringify(PARK)}}`, 0),
    ).toEqual({ send: true, line: PARK });
    expect(parseSpoken(PARK, 0)).toEqual({ send: true, line: PARK });
  });

  it('treats a decline as a decline, and a parsed answer is what the group is sent', async () => {
    const declined = parseSpoken('{"send": false, "why": "banter"}', 0);
    expect(declined).toEqual({ send: false, why: 'banter' });
    const database = {} as Database;
    await expect(
      composeSharedGroupLine(database, {
        familyId: '7686dc98-1fbc-450c-8823-fe52d3e44215',
        request: { kind: 'answer', lookup: null },
        language: 'en',
        parentWords: 'what should we do this weekend with a 7 year old?',
        voice: {
          async compose() {
            return declined ?? { send: false, why: 'declined' };
          },
        },
      }),
    ).resolves.toEqual({ send: false, fallback: 'declined' });

    const spoken = acceptSpoken({ send: true, line: PARK, language: 'en' }, 0);
    await expect(
      composeSharedGroupLine(database, {
        familyId: '7686dc98-1fbc-450c-8823-fe52d3e44215',
        request: { kind: 'answer', lookup: null },
        language: 'en',
        parentWords: 'what should we do this weekend with a 7 year old?',
        voice: {
          async compose() {
            if (!spoken?.send) throw new Error('unparsed');
            return spoken;
          },
        },
      }),
    ).resolves.toEqual({ send: true, body: PARK, source: 'composed' });
  });
});
