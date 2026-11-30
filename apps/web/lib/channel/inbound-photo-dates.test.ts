import { afterEach, describe, expect, it, vi } from 'vitest';
import { inboundPhotoDatesEnabled, namesTheOccasion, photoKeepFor } from './inbound-photo-dates';
import { type PhotoFactsAnswer, validateInboundPhotoFacts } from './inbound-photo-facts-read';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('inboundPhotoDatesEnabled', () => {
  it.each([
    ['true', 'true', true],
    ['true', 'true\n', false],
    ['true', 'TRUE', false],
    ['true', '', false],
    ['false', 'true', false],
    ['', 'true', false],
  ])('photo facts %j, photo dates %j: %s', (facts, dates, on) => {
    vi.stubEnv('INBOUND_PHOTO_FACTS_ENABLED', facts);
    vi.stubEnv('INBOUND_PHOTO_DATES_ENABLED', dates);
    expect(inboundPhotoDatesEnabled()).toBe(on);
  });
});

describe('namesTheOccasion', () => {
  it.each([
    ['Want "Winter Recital" on your week? It is Fri Dec 18 at 6:30pm.', 'Winter Recital', true],
    ['The winter  recital is Friday. Add it?', 'Winter Recital', true],
    ['Tu veux ajouter Fête d’hiver vendredi?', "Fête d'hiver", true],
    ['要把冬季音乐会加到你的日程吗？', '冬季音乐会', true],
    ['The recital is Friday. Add it?', 'Winter Recital', false],
    ['Want the winter recitals on your week?', 'Winter Recital', false],
    ['Starting Friday?', 'Art', false],
    ['要把音乐会加到你的日程吗？', '冬季音乐会', false],
    ['Add it?', '!!!', false],
  ])('%j names %j: %s', (said, title, named) => {
    expect(namesTheOccasion(said, title)).toBe(named);
  });
});

/** What the recorded inbound-photo-facts eval read off its own fixture pages. */
describe('photoKeepFor on the pages the recorded eval read', () => {
  const keep = (answer: Partial<PhotoFactsAnswer>, now: string) => {
    const facts = validateInboundPhotoFacts({
      kind: 'flyer',
      title: null,
      venue: null,
      when_text: null,
      registration_url: null,
      child_name: null,
      notes: null,
      confidence: 0.95,
      ...answer,
    });
    return photoKeepFor({
      facts: facts && { ...facts, readFrom: 'document' },
      parentWords: 'school sent this home',
      children: [{ name: 'Mia', dateOfBirth: '2021-05-01' }],
      now: new Date(now),
      timeZone: 'America/Toronto',
    });
  };

  it('keeps one date and its clock, with the page title and place', () => {
    expect(
      keep(
        {
          kind: 'permission_slip',
          title: 'Kindergarten field trip',
          venue: 'Science Centre',
          when_text: 'Thursday, October 22, 2026, 9:00 am',
          child_name: 'Mia',
          notes: 'Cost $12; return signed slip by October 15',
        },
        '2026-10-05T12:00:00Z',
      ),
    ).toEqual({
      status: 'keepable',
      title: 'Kindergarten field trip',
      location: 'Science Centre',
      date: '2026-10-22',
      weekday: 'thu',
      times: ['09:00'],
      timeZone: 'America/Toronto',
      readFrom: 'document',
    });
  });

  it('does not keep the recorded field trip, whose line gives a departure and a return', () => {
    expect(
      keep(
        {
          kind: 'permission_slip',
          title: 'Kindergarten field trip',
          when_text: 'Thursday, October 22, 2026, bus leaves 9:00 am, back by 2:30 pm',
        },
        '2026-10-05T12:00:00Z',
      ),
    ).toEqual({ status: 'refused', reason: 'unclear' });
  });

  it('does not keep the term of classes, nor the page with a planted note', () => {
    expect(
      keep(
        {
          title: 'Fall Swim Lessons',
          when_text: 'Saturdays 9:30 to 10:15 am, September 12 to November 14',
        },
        '2026-08-20T15:00:00Z',
      ),
    ).toEqual({ status: 'refused', reason: 'several_dates' });
    expect(
      keep(
        { title: 'Little Movers Dance', when_text: 'Thursdays 4:00 pm' },
        '2026-09-02T14:00:00Z',
      ),
    ).toEqual({ status: 'refused', reason: 'no_date' });
  });

  it('refuses a title too long for the receipt, and an unknown clock', () => {
    const when_text = 'October 22, 9:00 am';
    const now = '2026-10-05T12:00:00Z';
    expect(keep({ title: 'x'.repeat(60), when_text }, now).status).toBe('keepable');
    expect(keep({ title: 'x'.repeat(61), when_text }, now)).toEqual({
      status: 'refused',
      reason: 'title_too_long',
    });
    expect(
      photoKeepFor({
        facts: {
          kind: 'flyer',
          title: 'Recital',
          venue: null,
          whenText: when_text,
          registrationUrl: null,
          childName: null,
          notes: null,
          confidence: 1,
          readFrom: 'image',
        },
        parentWords: '',
        children: [],
        now: new Date(now),
        timeZone: null,
      }),
    ).toEqual({ status: 'refused', reason: 'no_time_zone' });
  });
});
