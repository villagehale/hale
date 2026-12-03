import { describe, expect, it } from 'vitest';
import { KAT_PROACTIVE_FIXTURES } from './kat-proactive-fixtures.mjs';
import {
  katProactiveFailures,
  katProactiveSelfCheck,
  modelStrings,
} from './kat-proactive-grade.mjs';

const P2 = KAT_PROACTIVE_FIXTURES.find((fixture) => fixture.id === 'P2');

describe('kat proactive grader', () => {
  it('passes its own structural gate', () => {
    expect(katProactiveSelfCheck()).toEqual([]);
  });

  it('reads tool input and text blocks as what the model wrote', () => {
    expect(
      modelStrings([
        { content: [{ type: 'tool_use', input: { message: 'Swim  closes\nFriday' } }] },
        { content: [{ type: 'text', text: 'hi' }] },
      ]),
    ).toEqual(['Swim closes Friday', 'hi']);
  });

  it("holds a sentence a page was cut out of as the model's own words", () => {
    const page = P2.pages[0];
    expect(
      katProactiveFailures({
        fixture: P2,
        bubbles: ['Swim sign-up closes Friday, grab a spot.', page],
        written: [`Swim sign-up closes Friday ${page}, grab a spot.`],
        composed: true,
      }),
    ).toEqual([]);
  });

  it('fails a draw that sent nothing, and one whose page never arrived', () => {
    expect(
      katProactiveFailures({ fixture: P2, bubbles: [], written: [], composed: false }),
    ).toEqual(['nothing composed: the sender would send nothing']);
    expect(
      katProactiveFailures({
        fixture: P2,
        bubbles: ['Swim sign-up closes Friday.'],
        written: ['Swim sign-up closes Friday.'],
        composed: true,
      }),
    ).toEqual([`page ${P2.pages[0]} did not arrive as its own bubble`]);
  });
});
