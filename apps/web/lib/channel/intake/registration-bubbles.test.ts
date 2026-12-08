import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  REGISTRATION_PROSE_BUBBLE_MAX,
  longestRegistrationProse,
  registrationBubbles,
  registrationLinesAlreadySent,
  registrationUrlSharesProse,
  restatesRegistrationOpening,
} from './registration-bubbles';

const PAGE =
  'https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/register-for-recreation-activities/';

describe('registration bubbles', () => {
  it('lifts a page address out of a sentence so it never shares a bubble', () => {
    const bubbles = registrationBubbles(
      `Toronto and East York opened Tue Dec 8 at 7 a.m. Details: ${PAGE}`,
      [PAGE],
    );
    expect(bubbles).toEqual(['Toronto and East York opened Tue Dec 8 at 7 a.m. Details', PAGE]);
    expect(registrationUrlSharesProse(bubbles, [PAGE])).toBe(false);
    expect(bubbles.filter((bubble) => bubble.includes(PAGE))).toEqual([PAGE]);
  });

  it('leaves a page address that is already its own bubble, however long', () => {
    const prose = 'Opened Tue Dec 8 at 7 a.m.';
    const bubbles = registrationBubbles(`${prose}\n${PAGE}`, [PAGE]);
    expect(bubbles).toEqual([prose, PAGE]);
    expect(PAGE.length).toBeGreaterThan(REGISTRATION_PROSE_BUBBLE_MAX);
    expect(longestRegistrationProse(bubbles, [PAGE])).toBe(prose.length);
  });

  it('sends the page once when the model wrote it twice', () => {
    const bubbles = registrationBubbles(`${PAGE}\nSee ${PAGE}`, [PAGE]);
    expect(bubbles.filter((bubble) => bubble === PAGE)).toEqual([PAGE]);
    expect(registrationUrlSharesProse(bubbles, [PAGE])).toBe(false);
  });

  it('tells the writer to cap prose, exempt the page, and not repeat a line already sent', () => {
    const skill = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../packages/agent/skills/intake-registration-opening.md',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    expect(skill).toContain(`${REGISTRATION_PROSE_BUBBLE_MAX} characters`);
    expect(skill).toContain('may be longer than 80 characters');
    expect(skill).toContain('its own bubble');
    expect(skill).toContain('facts.alreadySent');
    expect(skill).toContain('hard constraint');
    expect(skill).toContain('Answer forward');
  });

  it('treats a second opening that still says the date as a restatement', () => {
    const turn2 = 'Toronto Winter 2027 opened Tue Dec 8 at 7 a.m. for Toronto and East York.';
    const repeated = registrationBubbles(`${turn2} ${PAGE}`, [PAGE]);
    expect(restatesRegistrationOpening(repeated, turn2, '', [PAGE])).toBe(true);
    const paraphrased = registrationBubbles(
      `Toronto Winter 2027 registration opened Tue Dec 8 at 7 a.m. for Toronto and East York.\n${PAGE}`,
      [PAGE],
    );
    expect(restatesRegistrationOpening(paraphrased, turn2, '', [PAGE])).toBe(true);
    const forward = registrationBubbles(`The page is the next step.\n${PAGE}`, [PAGE]);
    expect(restatesRegistrationOpening(forward, turn2, '', [PAGE])).toBe(false);
  });

  it('keeps the hello out of the lines a second opening must not restate', () => {
    expect(
      registrationLinesAlreadySent([
        { direction: 'out', body: "Hi, I'm Hale." },
        {
          direction: 'out',
          body: 'Toronto Winter 2027 opened Tue Dec 8 at 7 a.m. for Toronto and East York.',
          registration: true,
        },
        { direction: 'out', body: PAGE, registration: true },
        { direction: 'in', body: 'when does registration open?' },
      ]),
    ).toBe(`Toronto Winter 2027 opened Tue Dec 8 at 7 a.m. for Toronto and East York.\n${PAGE}`);
  });
});
