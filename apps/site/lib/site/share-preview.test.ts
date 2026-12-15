import type { Metadata } from 'next';
import { describe, expect, it } from 'vitest';
import { SITE_URL } from '~/lib/app-url';
import { homeMetadata } from '~/lib/site/home-meta';
import { H1, H1_BRUSH, H1_LEAD, HERO_SHARE, ONE_LINER } from '~/lib/site/narrative';
import { notFoundMetadata } from '~/lib/site/not-found-copy';
import { HOME_SLOGAN, answerShareUrl, shareCardUrl } from '~/lib/site/share-cards';

/**
 * These imports are declared below via relative paths in the test file itself.
 * The assertions live with the pages so a missing image or a leftover price word
 * fails here, not in a crawler.
 */

import { generateMetadata as aboutPageMetadata } from '../../app/[locale]/about/page';
import { generateMetadata as activitiesMetadata } from '../../app/[locale]/activities/page';
import { generateMetadata as answerMetadata } from '../../app/[locale]/answers/[slug]/page';
import { generateMetadata as answersMetadata } from '../../app/[locale]/answers/page';
import { generateMetadata as contactMetadata } from '../../app/[locale]/contact/page';
import { generateMetadata as faqMetadata } from '../../app/[locale]/faq/page';
import { generateMetadata as pricingMetadata } from '../../app/[locale]/pricing/page';
import { generateMetadata as privacyMetadata } from '../../app/[locale]/privacy/page';
import { generateMetadata as termsMetadata } from '../../app/[locale]/terms/page';
import { generateMetadata as textMetadata } from '../../app/[locale]/text/page';

const en = { locale: 'en' as const };

function imageUrl(meta: Metadata): string {
  const images = meta.openGraph?.images;
  const first = Array.isArray(images) ? images[0] : images;
  if (first && typeof first === 'object' && 'url' in first) return String(first.url);
  return String(first ?? '');
}

function twitterCard(meta: Metadata): string | undefined {
  const twitter = meta.twitter;
  if (!twitter || !('card' in twitter) || typeof twitter.card !== 'string') return undefined;
  return twitter.card;
}

const BANNED = new RegExp(
  [
    '\\b',
    'fr',
    'ee',
    '\\b|planner for your kids|helper that plans|Find what’s on|sign-up morning',
  ].join(''),
  'i',
);

describe('share previews', () => {
  it('gives every listed page a large card, an absolute image, and a canonical og:url', async () => {
    const pages: Array<{
      name: string;
      url: string;
      image: string;
      meta: Metadata;
    }> = [
      { name: 'home', url: `${SITE_URL}/`, image: shareCardUrl('home'), meta: homeMetadata('en') },
      {
        name: 'pricing',
        url: `${SITE_URL}/pricing`,
        image: shareCardUrl('pricing'),
        meta: await pricingMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'faq',
        url: `${SITE_URL}/faq`,
        image: shareCardUrl('faq'),
        meta: await faqMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'about',
        url: `${SITE_URL}/about`,
        image: shareCardUrl('about'),
        meta: await aboutPageMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'activities',
        url: `${SITE_URL}/activities`,
        image: shareCardUrl('activities'),
        meta: await activitiesMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'answers',
        url: `${SITE_URL}/answers`,
        image: shareCardUrl('answers'),
        meta: await answersMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'contact',
        url: `${SITE_URL}/contact`,
        image: shareCardUrl('contact'),
        meta: await contactMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'privacy',
        url: `${SITE_URL}/privacy`,
        image: shareCardUrl('privacy'),
        meta: await privacyMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'terms',
        url: `${SITE_URL}/terms`,
        image: shareCardUrl('terms'),
        meta: await termsMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: 'text',
        url: `${SITE_URL}/text`,
        image: shareCardUrl('text'),
        meta: await textMetadata({ params: Promise.resolve(en) }),
      },
      {
        name: '404',
        url: SITE_URL,
        image: shareCardUrl('not-found'),
        meta: notFoundMetadata('en'),
      },
    ];

    for (const page of pages) {
      expect(twitterCard(page.meta), page.name).toBe('summary_large_image');
      expect(imageUrl(page.meta), page.name).toBe(page.image);
      expect(imageUrl(page.meta), page.name).toMatch(/^https:\/\//);
      expect(page.meta.openGraph?.url, page.name).toBe(page.url);
      expect(String(page.meta.openGraph?.url)).toMatch(/^https:\/\//);
    }
  });

  it('uses the approved home, pricing, faq, and about preview copy', async () => {
    const home = homeMetadata('en');
    expect(home.title).toBe(`Hale: ${H1}`);
    expect(home.openGraph?.title).toBe(`Hale: ${H1}`);
    expect(home.twitter && 'title' in home.twitter ? home.twitter.title : '').toBe(`Hale: ${H1}`);
    expect(home.openGraph?.description).toBe(HERO_SHARE);
    expect(home.twitter && 'description' in home.twitter ? home.twitter.description : '').toBe(
      home.openGraph?.description,
    );
    const homeImage = home.openGraph?.images;
    const homeAlt = Array.isArray(homeImage) ? homeImage[0] : homeImage;
    expect(homeAlt && typeof homeAlt === 'object' && 'alt' in homeAlt ? homeAlt.alt : '').toBe(
      `Hale. ${H1_LEAD} ${H1_BRUSH}`,
    );
    expect(HOME_SLOGAN.en.plain).toBe('From “we should” to “we’re in.”');

    const pricing = await pricingMetadata({ params: Promise.resolve(en) });
    expect(pricing.title).toBe('Pricing · Hale');
    expect(pricing.openGraph?.description).toBe(ONE_LINER);

    const faq = await faqMetadata({ params: Promise.resolve(en) });
    expect(faq.title).toBe('Questions about Hale · Hale');
    expect(faq.openGraph?.description).toBe(
      'What Hale does, what it reads, how it keeps your family’s data private, and why it never signs up or pays without your ok.',
    );

    const about = await aboutPageMetadata({ params: Promise.resolve(en) });
    expect(about.openGraph?.description).toContain('Barton Dong');
    expect(about.openGraph?.description).toContain('an AI family agent');
  });

  it('does not sell Hale with the retired pitch in the new preview copy', async () => {
    const blobs = [
      JSON.stringify(homeMetadata('en').openGraph),
      JSON.stringify(homeMetadata('en').twitter),
      JSON.stringify((await pricingMetadata({ params: Promise.resolve(en) })).openGraph),
      JSON.stringify((await faqMetadata({ params: Promise.resolve(en) })).openGraph),
      JSON.stringify((await aboutPageMetadata({ params: Promise.resolve(en) })).openGraph),
    ];
    for (const blob of blobs) expect(blob).not.toMatch(BANNED);
  });

  it('points an article card at an absolute image and keeps the article description', async () => {
    const meta = await answerMetadata({
      params: Promise.resolve({ locale: 'en' as const, slug: 'newborn-cluster-feeding' }),
    });
    expect(meta.openGraph && 'url' in meta.openGraph ? meta.openGraph.url : '').toBe(
      `${SITE_URL}/answers/newborn-cluster-feeding`,
    );
    expect(imageUrl(meta)).toBe(answerShareUrl('newborn-cluster-feeding'));
    expect(twitterCard(meta)).toBe('summary_large_image');
    expect(String(meta.description)).toContain('cluster feeding');
  });
});
