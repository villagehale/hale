import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allAnswers, publishedAnswers } from '~/lib/answers/index.js';
import { SITE_URL } from '~/lib/app-url.js';
import { ONE_LINER } from '~/lib/site/narrative.js';
import { GET } from './route.js';

/**
 * llms.txt is the AI-assistant-facing index: it must list every published answer
 * page and never a held draft — the same review-before-index gate the sitemap
 * enforces. If a held page leaked in here, an assistant could surface unreviewed
 * YMYL health copy. These assertions lock the gate and the self-describing header.
 */

async function body(): Promise<string> {
  return (await GET()).text();
}

describe('llms.txt', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('is served as plain text', async () => {
    const res = await GET();
    expect(res.headers.get('content-type')).toContain('text/plain');
  });

  it('lists every published answer page by its canonical URL', async () => {
    const text = await body();
    for (const page of publishedAnswers) {
      expect(text).toContain(`${SITE_URL}/answers/${page.slug}`);
    }
  });

  it('lists exactly the published answers — no held drafts leak in', async () => {
    const text = await body();
    const listedSlugs = [...text.matchAll(/\/answers\/([a-z0-9-]+)\)/g)].map((m) => m[1]);
    expect(new Set(listedSlugs)).toEqual(new Set(publishedAnswers.map((p) => p.slug)));

    for (const page of allAnswers.filter((a) => !a.published)) {
      expect(text).not.toContain(`/answers/${page.slug})`);
    }
  });

  it('describes what Hale is and that the content is cited, not medical advice', async () => {
    const text = await body();
    expect(text).toMatch(/^# Hale/);
    expect(text).toContain(ONE_LINER);
    expect(text).toContain('Signs them up with your ok.');
    expect(text.toLowerCase()).not.toContain('family ai');
    expect(text.toLowerCase()).toContain('0–18');
    expect(text.toLowerCase()).toContain('not medical advice');
    expect(text).not.toContain('/for-centres');
    expect(text).toContain('Toronto');
    expect(text).toContain('In Canada, Plus is $59/yr and Max is $99/yr.');
    expect(text).toContain('In the US, Plus is $39/yr and Max is $79/yr. Through Dec 31.');
    expect(text).toContain(
      'These are first-year prices: after the first year, each plan renews at its regular price, $159/yr and $329/yr in Canada, $119/yr and $259/yr in the US.',
    );
    // Regular prices appear once each, only as the renewal after the first year.
    for (const regular of ['$159', '$329', '$119', '$259']) {
      expect(text.split(regular)).toHaveLength(2);
    }
    expect(text).not.toContain('Paid plans are Plus and Max.');
    expect(text).toContain('Full refund anytime if it’s not for you.');
    expect(text).not.toMatch(/\b(CAD|USD|C\$|US\$)\b/);
    expect(text).not.toMatch(/until paid plans/i);
    expect(text).not.toMatch(/\bfounders?\b/i);
    expect(text).not.toMatch(/founding\s+famil/i);
    expect(text.toLowerCase()).not.toContain(['first', 'families'].join(' '));
    expect(text.toLowerCase()).not.toContain(['one of our', 'first'].join(' '));
  });

  it('describes Family after the cutoff', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.setSystemTime(new Date('2027-01-01T00:00:00-05:00'));
    const text = await body();
    expect(text).toContain('In Canada, Family is $15/mo or $129/yr.');
    expect(text).toContain('In the US, Family is $12/mo or $99/yr.');
    expect(text).not.toContain('Plus is $59/yr');
    expect(text).not.toContain('Max is $99/yr');
  });
});
