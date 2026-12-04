import { describe, expect, it } from 'vitest';
import { winterRegistrationWindow } from './city/cycle';
import type { OfficialSite } from './city/official-site';
import { stripHtml } from './fetch';
import { MILTON_LOGIN_HTML, MILTON_LOGIN_JSON } from './fixtures/milton-login-content';
import { liveOpeningSentence } from './live-window';
import type { RegistrationPageFetch } from './page';
import { registrationPageUrl } from './page';
import { discoverRegistrationPortals, readPortalLoginSchedule } from './portal-schedule';

/**
 * The Milton login-content page, as fetched 2026-12-04. Dates come from that
 * document. The host map in portal-schedule.ts is only the zone of its clocks.
 */

const NOW = new Date('2026-12-04T15:00:00.000Z');
const URL =
  'https://townofmilton.perfectmind.com/SocialSite/MemberRegistration/GetLoginPageCustomContent?locationId=';
const SITE: OfficialSite = {
  status: 'found',
  host: 'milton.ca',
  website: 'http://www.milton.ca/',
  source: 'wikidata:Q425057',
  referenced: true,
};

function read(
  raw: string,
  host = 'townofmilton.perfectmind.com',
  season: ReturnType<typeof winterRegistrationWindow> | null = winterRegistrationWindow(NOW),
  cycleLabel = 'Winter 2027',
) {
  return readPortalLoginSchedule(raw, {
    sourceUrl: URL,
    checkedAt: NOW,
    host,
    cycleLabel,
    season,
  });
}

const fetched = (html: string): RegistrationPageFetch => ({
  outcome: 'fetched',
  body: Buffer.from(html),
});

describe('readPortalLoginSchedule', () => {
  it('reads both winter mornings from the login-content document, after they have opened', () => {
    const reading = read(MILTON_LOGIN_JSON);

    expect(reading).toMatchObject({
      status: 'verified',
      reader: 'perfectmind',
      timeZone: 'America/Toronto',
      programOnPage: '2027 Winter Registered Programs',
      dates: [
        { kind: 'preview', date: '2026-11-24', time: '07:00', yearFrom: 'printed_weekday' },
        { kind: 'resident_open', date: '2026-12-01', time: '07:00', yearFrom: 'printed_weekday' },
        { kind: 'general_open', date: '2026-12-03', time: '07:00', yearFrom: 'printed_weekday' },
      ],
    });
    if (reading.status !== 'verified') throw new Error('expected verified');
    const pageText = stripHtml(MILTON_LOGIN_HTML);
    for (const date of reading.dates) {
      expect(date.time).not.toBe('00:00');
      expect(date.evidence.length).toBeGreaterThan(0);
      for (const quote of date.evidence) expect(pageText).toContain(quote);
    }
    expect(MILTON_LOGIN_JSON).toContain('December 1 (Tuesday)');
    expect(MILTON_LOGIN_JSON).toContain('December 3 (Thursday)');
    expect(MILTON_LOGIN_JSON).toContain('7:00');
    expect(reading.dates.map((date) => date.date)).not.toContain('2027-02-09');
    expect(reading.dates.map((date) => date.date)).not.toContain('2027-02-11');

    const sentence = liveOpeningSentence(
      { city: 'Milton', district: null },
      'Winter 2027',
      reading,
      NOW,
    );
    expect(sentence).toContain('residents Tue Dec 1 at 7 a.m.');
    expect(sentence).toContain('non-residents Thu Dec 3 at 7 a.m.');
    expect(sentence).toContain(URL);
    expect(sentence).not.toMatch(/12:00 a\.m\.|midnight/i);
  });

  it('reads the season that comes first in the label, including autumn as fall', () => {
    const yearFirst = read(
      MILTON_LOGIN_JSON,
      'townofmilton.perfectmind.com',
      winterRegistrationWindow(NOW),
      '2027 Winter',
    );
    expect(yearFirst.status).toBe('verified');

    const fallHeading = MILTON_LOGIN_HTML.replace('2027 Winter', '2027 Fall');
    const autumn = read(
      JSON.stringify({ customContentElementContent: fallHeading }),
      'townofmilton.perfectmind.com',
      winterRegistrationWindow(NOW),
      'Autumn 2027',
    );
    expect(autumn.status).toBe('verified');

    const fallFirst = read(
      MILTON_LOGIN_JSON,
      'townofmilton.perfectmind.com',
      winterRegistrationWindow(NOW),
      'Fall 2026 and Winter 2027',
    );
    expect(fallFirst).toMatchObject({ status: 'unverified', reason: 'no_dates_for_cycle' });
  });

  it('does not invent a midnight when the opening line prints no clock', () => {
    const html = MILTON_LOGIN_HTML.replace(
      'Registration opens at <strong>7:00am</strong> on <strong>December 1 (Tuesday)</strong>',
      'Registration opens on <strong>December 1 (Tuesday)</strong>',
    );
    const reading = read(JSON.stringify({ customContentElementContent: html }));
    expect(reading).toMatchObject({ status: 'unverified', reason: 'no_dates_for_cycle' });
    expect(reading).not.toHaveProperty('dates');
    expect(reading).not.toHaveProperty('time');
  });

  it('drops a weekday that is not that calendar day', () => {
    const reading = read(
      MILTON_LOGIN_JSON.replace('December 1 (Tuesday)', 'December 1 (Wednesday)'),
    );
    expect(reading).toMatchObject({ status: 'unverified', reason: 'invalid_date' });
    expect(reading).not.toHaveProperty('dates');
  });

  it('does not guess a zone for a portal host it has not read', () => {
    const reading = read(MILTON_LOGIN_JSON, 'cityofexample.perfectmind.com');
    expect(reading).toMatchObject({ status: 'unverified', reason: 'unknown_time_zone' });
    expect(reading).not.toHaveProperty('dates');
  });

  it('does not pin a year when the caller has no season window', () => {
    const reading = read(MILTON_LOGIN_JSON, 'townofmilton.perfectmind.com', null);
    expect(reading).toMatchObject({ status: 'unverified', reason: 'incomplete_date' });
    expect(reading).not.toHaveProperty('dates');
  });

  it('names a body that is not the vendor document', () => {
    expect(read('not json')).toMatchObject({ status: 'unreadable', reason: 'no_model' });
    expect(read('{"other":1}')).toMatchObject({ status: 'unreadable', reason: 'bad_model' });
  });
});

describe('discoverRegistrationPortals', () => {
  const HOME = 'https://www.milton.ca/';
  const PORTAL = 'https://townofmilton.perfectmind.com';
  const LOGIN = `${PORTAL}/SocialSite/MemberRegistration/GetLoginPageCustomContent?locationId=`;
  const linked = `<html><title>Town of Milton</title>
    <a href="https://content.perfectmind.com/logo.png">logo</a>
    <a href="${PORTAL}/23453/Clients/BookMe4?widgetId=15f6af07-39c5-473e-b053-96653f77a406&amp;embed=False">Register</a>
    </html>`;

  it('reads the login-content URL linked from the homepage, over https', async () => {
    const seen: string[] = [];
    const urls = await discoverRegistrationPortals(
      async (url) => {
        seen.push(url);
        return url === HOME ? fetched(linked) : { outcome: 'failed', reason: 'network_error' };
      },
      SITE,
      'Milton',
    );
    expect(urls).toEqual([LOGIN]);
    expect(seen).toEqual([HOME]);
    expect(registrationPageUrl(LOGIN).outcome).toBe('allowed');
  });

  it('follows one recreation page when the homepage has no portal link', async () => {
    const child = 'https://www.milton.ca/explore-play/recreation-active-living/';
    const home = `<html><title>Town of Milton</title><a href="${child}">Play</a><a href="https://www.milton.ca/news/">News</a></html>`;
    const seen: string[] = [];
    const urls = await discoverRegistrationPortals(
      async (url) => {
        seen.push(url);
        if (url === HOME) return fetched(home);
        if (url === child) return fetched(linked.replace('Town of Milton', 'Recreation'));
        return { outcome: 'failed', reason: 'network_error' };
      },
      SITE,
      'Milton',
    );
    expect(urls).toEqual([LOGIN]);
    expect(seen).toEqual([HOME, child]);
  });

  it('ignores a page that does not name the city', async () => {
    const urls = await discoverRegistrationPortals(
      async () => fetched(linked.replace('Town of Milton', 'Welcome')),
      SITE,
      'Milton',
    );
    expect(urls).toEqual([]);
  });

  it('does not follow a redirect off the official site', async () => {
    const seen: string[] = [];
    const urls = await discoverRegistrationPortals(
      async (url) => {
        seen.push(url);
        return { outcome: 'redirected', location: 'https://evil.example/milton' };
      },
      SITE,
      'Milton',
    );
    expect(urls).toEqual([]);
    expect(seen).toEqual([HOME]);
  });
});
