import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { winterRegistrationWindow } from './city/cycle';
import type { TorontoDistrict } from './fsa-municipalities';
import { liveOpeningSentence } from './live-window';
import type { RegistrationPageFetch } from './page';
import { readPrintedRegistrationRows } from './printed-rows';
import { type RegistrationReaderPorts, createRegistrationReader } from './read';
import type { ExtractedWindow } from './verify-window';

/**
 * The register page as the reader sees it after the tags are stripped, saved
 * 2026-12-08. Toronto, East York and Etobicoke open Tuesday, December 8 at 7 a.m.
 * North York and Scarborough open Wednesday, December 9 at 7 a.m. The cells
 * print no year.
 */
const PAGE = readFileSync(
  join(__dirname, 'fixtures/toronto-recreation-registration-2026-12-08.txt'),
  'utf8',
);
const URL =
  'https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/register-for-recreation-activities/';
const OPENING_DAY = new Date('2026-12-08T10:00:00.000Z');
const AFTER_OPEN = new Date('2026-12-08T15:00:00.000Z');

function read(sourceUrl: string, now: Date = OPENING_DAY) {
  return readPrintedRegistrationRows(PAGE, {
    sourceUrl,
    checkedAt: now,
    cycleLabel: 'Winter 2027 (toronto east york)',
    season: winterRegistrationWindow(now),
  });
}

function sentence(district: TorontoDistrict, now: Date) {
  const reading = read(URL, now);
  if (reading === null) throw new Error('expected the table to be read');
  return liveOpeningSentence({ city: 'Toronto', district }, 'Winter 2027', reading, now);
}

const notPublished = (): ExtractedWindow => ({
  found: false,
  reason: 'not_published',
  cycleOnPage: null,
  yearEvidence: null,
  evidence: null,
  preview: null,
  residentOpen: null,
  generalOpen: null,
  unclassifiedOpen: null,
  partialDates: [],
  timeZone: null,
  timeZoneEvidence: null,
  note: null,
  confidence: 0.95,
});

function ports(body: string, extract: RegistrationReaderPorts['extract']) {
  const fetched: RegistrationPageFetch = { outcome: 'fetched', body: Buffer.from(body) };
  return {
    fetchBody: vi.fn(async () => fetched),
    extract: vi.fn(extract),
  };
}

describe('Toronto printed registration table (VIL-943)', () => {
  it('gives M6G Tuesday December 8 at 7 a.m., and the other district Wednesday', () => {
    const reading = read(URL);
    expect(reading).toMatchObject({
      status: 'verified',
      reader: 'printed',
      timeZone: 'America/Toronto',
      sourceUrl: URL,
    });
    if (reading === null) return;
    expect(reading.dates.map((date) => [date.date, date.time])).toEqual([
      ['2026-12-01', '07:00'],
      ['2026-12-07', '10:00'],
      ['2026-12-08', '07:00'],
      ['2026-12-09', '07:00'],
    ]);
    expect(reading.dates.some((date) => date.date === '2026-11-30')).toBe(false);
    for (const date of reading.dates) {
      for (const quote of date.evidence) expect(PAGE).toContain(quote);
    }

    const before = sentence('toronto_east_york', OPENING_DAY);
    const [line, url] = before?.split('\n') ?? [];
    expect(line).toContain('opens Tue Dec 8 at 7 a.m.');
    expect(line).toContain('Toronto and East York');
    expect(url).toBe(URL);
    expect(before).not.toContain('Dec 9');
    expect(before).not.toMatch(/which part/i);
    expect(before).not.toMatch(/no opening date|not posted/i);

    const after = sentence('toronto_east_york', AFTER_OPEN);
    expect(after).toContain('opened Tue Dec 8 at 7 a.m.');
    expect(after).toContain('Toronto and East York');
    expect(after).not.toContain('Dec 9');

    expect(sentence('etobicoke_york', OPENING_DAY)).toContain(
      'opens Tue Dec 8 at 7 a.m. for Etobicoke York',
    );
    const north = sentence('north_york', OPENING_DAY);
    expect(north).toContain('opens Wed Dec 9 at 7 a.m. for North York');
    expect(north).not.toContain('Dec 8');
    const scarborough = sentence('scarborough', OPENING_DAY);
    expect(scarborough).toContain('opens Wed Dec 9 at 7 a.m. for Scarborough');
    expect(scarborough).not.toContain('Dec 8');
  });

  it('is null when the page prints no date, and for a host that is not Toronto', () => {
    const context = {
      sourceUrl: URL,
      checkedAt: OPENING_DAY,
      cycleLabel: 'Winter 2027',
      season: winterRegistrationWindow(OPENING_DAY),
    };
    expect(
      readPrintedRegistrationRows('Winter registration dates have not been posted.', context),
    ).toBeNull();
    expect(read(URL.replace('www.toronto.ca', 'example.com'))).toBeNull();
  });

  it('reads the table without the model, and still asks the model everywhere else', async () => {
    const html = `<html><body><p>${PAGE}</p></body></html>`;
    const target = {
      municipality: 'Toronto',
      programDomain: 'rec_program' as const,
      cycleLabel: 'Winter 2027 (toronto east york)',
      sourceUrl: URL,
    };
    const pinned = ports(html, async () => {
      throw new Error('the printed table must not reach the model');
    });
    const reading = await createRegistrationReader(pinned, {
      yearFromWeekday: winterRegistrationWindow,
    })(target, OPENING_DAY);
    expect(reading.status).toBe('verified');
    if (reading.status !== 'verified') return;
    expect(reading.reader).toBe('printed');
    expect(reading.dates).toEqual(
      expect.arrayContaining([expect.objectContaining({ date: '2026-12-08', time: '07:00' })]),
    );
    expect(pinned.extract).not.toHaveBeenCalled();

    const otherHost = ports(html, async () => notPublished());
    await createRegistrationReader(otherHost, { yearFromWeekday: winterRegistrationWindow })(
      { ...target, sourceUrl: 'https://example.com/register' },
      OPENING_DAY,
    );
    expect(otherHost.extract).toHaveBeenCalledOnce();

    const noYear = ports(html, async () => notPublished());
    await createRegistrationReader(noYear)(target, OPENING_DAY);
    expect(noYear.extract).toHaveBeenCalledOnce();
  });
});
