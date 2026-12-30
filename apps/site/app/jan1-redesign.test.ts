import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { publishedAnswers } from '../lib/answers/index.js';
import AboutPage from './[locale]/about/page.js';
import ActivitiesHub from './[locale]/activities/page.js';
import AnswerRoute from './[locale]/answers/[slug]/page.js';
import AnswersIndexPage from './[locale]/answers/page.js';
import ContactPage from './[locale]/contact/page.js';
import FaqPage from './[locale]/faq/page.js';
import LandingPage from './[locale]/page.js';
import PricingPage from './[locale]/pricing/page.js';
import PrivacyPage from './[locale]/privacy/page.js';
import TermsPage from './[locale]/terms/page.js';
import TextPage from './[locale]/text/page.js';

const locales = ['en', 'fr', 'zh'] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Jan 1 redesign flag', () => {
  it('stays off the current site when the flag is unset', async () => {
    vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+16475551234');
    const html = renderToStaticMarkup(
      await LandingPage({ params: Promise.resolve({ locale: 'en' as const }) }),
    );
    expect(html).toContain('class="stage"');
    expect(html).not.toContain('nav-pill');
  });

  it('renders every marketing page in en, fr, and zh when the flag is on', async () => {
    vi.stubEnv('SITE_JAN1_REDESIGN_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+16475551234');
    const slug = publishedAnswers[0]?.slug;
    if (!slug) throw new Error('no published guide');

    for (const locale of locales) {
      const params = Promise.resolve({ locale });
      const pages = [
        await LandingPage({ params }),
        await PricingPage({ params, searchParams: Promise.resolve({}) }),
        await FaqPage({ params, searchParams: Promise.resolve({}) }),
        await AboutPage({ params, searchParams: Promise.resolve({}) }),
        await ContactPage({ params, searchParams: Promise.resolve({}) }),
        await ActivitiesHub({ params, searchParams: Promise.resolve({}) }),
        await AnswersIndexPage({ params, searchParams: Promise.resolve({}) }),
        await AnswerRoute({
          params: Promise.resolve({ locale, slug }),
          searchParams: Promise.resolve({}),
        }),
        await TextPage({ params, searchParams: Promise.resolve({}) }),
        await PrivacyPage({ params, searchParams: Promise.resolve({}) }),
        await TermsPage({ params, searchParams: Promise.resolve({}) }),
      ];
      for (const page of pages) {
        const html = renderToStaticMarkup(page);
        expect(html, locale).toContain('nav-pill');
        expect(html, locale).toContain('site-footer');
      }

      const home = renderToStaticMarkup(await LandingPage({ params }));
      const pricing = renderToStaticMarkup(
        await PricingPage({ params, searchParams: Promise.resolve({}) }),
      );
      expect(home).toContain('/api/checkout?plan=family');
      expect(home).toContain('/api/checkout?plan=family&amp;interval=monthly');
      expect(home).not.toContain('tier=plus');
      expect(pricing).toContain('/api/checkout?plan=family');
      expect(pricing).not.toContain('tier=plus');
      // Unit renders have no geo header, so the visitor currency is CAD.
      expect(home).toContain('$129');
      expect(home).toContain('$15/mo');
      expect(pricing).toContain('$129');
      const answers = renderToStaticMarkup(
        await AnswersIndexPage({ params, searchParams: Promise.resolve({}) }),
      );
      expect(answers.match(/guide-card/g)?.length).toBe(publishedAnswers.length);
      expect(publishedAnswers).toHaveLength(15);
      const guide = renderToStaticMarkup(
        await AnswerRoute({
          params: Promise.resolve({ locale, slug }),
          searchParams: Promise.resolve({}),
        }),
      );
      if (locale === 'fr') {
        expect(guide).toContain('Pourquoi mon nouveau-né veut-il boire sans arrêt le soir?');
      }
      if (locale === 'zh') {
        expect(guide).toContain('为什么我家新生儿晚上总想吃？');
      }
      expect(guide).toContain('/jan1/assets/photos/library.jpg');
      expect(guide).not.toContain('guide-card');
      const tantrums = renderToStaticMarkup(
        await AnswerRoute({
          params: Promise.resolve({ locale, slug: 'toddler-tantrums-how-to-handle' }),
          searchParams: Promise.resolve({}),
        }),
      );
      expect(tantrums).toContain('/jan1/assets/photos/craft.jpg');
      const text = renderToStaticMarkup(
        await TextPage({ params, searchParams: Promise.resolve({}) }),
      );
      expect(text).not.toContain('sms:');
      expect(text).toContain('QR code — scan to text Hale');
      if (locale === 'en') {
        expect(home).toContain('Everything in Text');
        expect(home).toContain('Hale signs your kids up.');
        expect(home).toContain('You just say yes.');
        expect(home).not.toContain('hero-paper');
        expect(home).toContain('hero-decor');
        expect(home).toContain('hd-sun');
        expect(home).toContain('hd-wave');
        expect(home).toContain('hd-ring');
        expect(home).not.toContain('hd-skate');
        expect(home).toContain('hc-photo');
        expect(home).toContain('skating');
        expect(home).toContain('crafts');
        expect(home).toContain('art class');
        expect(home).toContain('music');
        expect(home).toContain('phone-stage');
        expect(home.indexOf('class="polaroid"')).toBeGreaterThan(home.indexOf('phone-stage'));
      }
    }
  });
});
