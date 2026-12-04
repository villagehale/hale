import { describe, expect, it } from 'vitest';
import { type MorningComposeInput, morningRefusals, morningUserMessage } from './morning-compose';

const FACTS: MorningComposeInput = {
  language: 'en',
  now: { date: 'Tuesday, September 15, 2026', time: '6:20 a.m.' },
  window: 'Markham Fall 2026 programs',
  portal: 'Markham ePLAY',
  link: 'https://cityofmarkham.perfectmind.com/x',
  situation: 'moved',
  opensOn: 'Tuesday, September 15, 2026',
  had: '6:30 a.m.',
  setup: 'told_done',
  ageBand: null,
  children: 1,
  pageShows: { date: 'Tuesday, September 15, 2026', time: '7:30 a.m.' },
};

describe('VIL-484 · morningRefusals', () => {
  it('refuses empty, a missing link and a link that was not handed', () => {
    expect(morningRefusals('  ', FACTS)).toEqual(['empty']);
    expect(morningRefusals('It moved.', FACTS)).toContain('link_missing');
    expect(morningRefusals(`${FACTS.link} https://evil.example`, FACTS)).toContain('other_link');
  });
  it('refuses a midnight clock when no opening time was handed', () => {
    const dateOnly = { ...FACTS, had: null, pageShows: null };
    expect(morningRefusals(`Opens at 12:00 a.m. ${FACTS.link}`, dateOnly)).toContain(
      'unpublished_midnight',
    );
    expect(morningRefusals(`Opens at midnight. ${FACTS.link}`, dateOnly)).toContain(
      'unpublished_midnight',
    );
    expect(morningRefusals(`Opens December 16. ${FACTS.link}`, dateOnly)).toEqual(['opening_day']);
    expect(morningRefusals(`Opens Tuesday, September 15. ${FACTS.link}`, dateOnly)).toEqual([]);
  });

  it('passes a text carrying the one link', () => {
    expect(morningRefusals(`Moved to 7:30. ${FACTS.link}`, FACTS)).toEqual([]);
  });
});

describe('morningUserMessage', () => {
  it('is just the facts on the first try', () => {
    expect(morningUserMessage(FACTS)).toBe(JSON.stringify(FACTS));
  });

  it('on a retry, includes the last draft and why it was refused', () => {
    expect(
      JSON.parse(
        morningUserMessage(FACTS, {
          priorDraft: 'Ready to go. https://example.test',
          refusedBecause: ['ready to go is not a fact about their account'],
        }),
      ),
    ).toEqual({
      facts: FACTS,
      priorDraft: 'Ready to go. https://example.test',
      refusedBecause: ['ready to go is not a fact about their account'],
    });
  });
});
