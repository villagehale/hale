import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LandingPage from './[locale]/page.js';

/**
 * villagehale.com — the English homepage is the approved redesign.
 * French and Chinese still render the v4 landing; those pins live in
 * landing-locales.test.ts. What stays true here: no signup funnel, no
 * readable phone number, the chooser owns the homepage doors, and the
 * outward copy is the final design.
 */

const LIVE_NUMBER = '+16475551234';

async function renderLanding(number: string): Promise<string> {
  vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', number);
  const html = renderToStaticMarkup(
    await LandingPage({ params: Promise.resolve({ locale: 'en' as const }) }),
  );
  vi.unstubAllEnvs();
  return html;
}

const LIVE_HTML = await renderLanding(LIVE_NUMBER);
const EMPTY_HTML = await renderLanding('');

function render({ number = LIVE_NUMBER }: { number?: string } = {}): string {
  return number === '' ? EMPTY_HTML : LIVE_HTML;
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('landing — the redesign hero', () => {
  const html = render();
  const text = visibleText(html);

  it('opens on the shore, with one H1 at the approved sizes', () => {
    expect(html).toContain('class="stage"');
    expect(html).toContain('shore-art');
    expect([...html.matchAll(/<h1[\s>]/g)]).toHaveLength(1);
    expect(html).toContain('class="h1-lead ');
    expect(html).toContain('Hale signs your kids up.');
    expect(html).toContain('h1-name');
    expect(html).toContain('You just say yes.');
    expect(html).toContain(
      'Swim, skating, camps, and city rec across the US and Canada \u2014 handled over text.',
    );
    expect(html).not.toContain('Signs your kids up for classes');
    expect(html).not.toContain('Near you.');
    expect(html).not.toContain('Tonight.');
    const phone = html.match(/class="phone"[\s\S]*?class="home"/)?.[0] ?? '';
    expect(phone).toContain('data-motion-step="0.6"');
    expect(phone).toContain('>yes<');
    expect(phone).toContain('data-motion-step="1.6"');
    expect(phone).toContain('data-motion-typing');
    expect(phone).toContain('Done, he\u2019s in. Tap to pay $84');
    expect(html).toContain('data-motion-step="2.5"');
    expect(html).toContain('data-motion-step="3.2"');
    expect(html).toContain('From \u201cwe should\u201d to \u201cwe\u2019re in.\u201d');
    expect(html).not.toContain('From \u201cwe should\u201d<br/>to \u201cwe\u2019re in.\u201d');
    const css = readFileSync(fileURLToPath(new URL('./redesign.css', import.meta.url)), 'utf8');
    expect(css).toMatch(/\.rd h1 \{[^}]*font-size: 84px;/);
    expect(css).toContain('.rd h1 { font-size: 54px;');
    expect(css).toContain('.rd .hero h1 .h1-lead { font-size: 66px; }');
    expect(css).toContain('font-size: 74px;');
    expect(css).toContain('.rd .hero h1 .h1-lead { font-size: 42px; }');
    expect(css).toContain('font-size: 48px;');
  });

  it('shows Library playgroup on the hero calendar', () => {
    expect(text).toContain('Library playgroup');
    expect(text).not.toContain('EarlyON');
  });

  it('keeps the homepage doors on the chooser, never a composer', () => {
    expect(html).not.toContain('href="sms:');
    expect(html).toContain('data-cta="cta_message_click"');
    for (const placement of ['header', 'hero', 'closing']) {
      expect(html).toContain(`data-cta-placement="${placement}"`);
    }
  });

  it('never prints the digits, in any grouping', () => {
    const digits = LIVE_NUMBER.replace(/\D/g, '');
    expect(text).not.toContain(digits);
    expect(html).not.toContain(LIVE_NUMBER);
  });

  it('states the three tiers without a countdown', () => {
    expect(text).toContain('Start with a text.');
    expect(text).toContain('Paid plans are Plus and Max.');
    expect(text).toContain('Full refund anytime if it’s not for you.');
    expect(text).not.toContain('Founding ' + 'famil' + 'ies join ' + 'fr' + 'ee.');
    expect(text).not.toMatch(/only \d+ (spots|left)|hurry|limited time/i);
  });

  it('says Hale signs up on a yes and you pay yourself, and drops place names outside the design', () => {
    expect(text).toContain('With your ok.');
    expect(text).toContain('You say yes, and you pay.');
    for (const banned of ['GTA', 'Georgetown', 'Stouffville', 'Your data stays in Canada']) {
      expect(text).not.toContain(banned);
    }
  });
});

describe('landing — no signup funnel', () => {
  it('has no web signup funnel anywhere', () => {
    const html = render();
    expect(html).not.toContain('/onboarding');
    expect(html).not.toContain('Get started');
  });

  it('offers Sign in only as the chrome’s quiet door', () => {
    const html = render();
    expect(html).toContain('href="https://app.villagehale.com/sign-in"');
    expect(html).not.toContain('btn-primary">Sign in');
  });
});

describe('landing — structured data and the empty number', () => {
  it('emits its own JSON-LD graph', () => {
    expect(render()).toContain('application/ld+json');
    expect(render()).toContain('SoftwareApplication');
  });

  it('carries a partner code onto /text, folded to lowercase', async () => {
    vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', LIVE_NUMBER);
    const cases = [
      { search: { s: 'CR02' }, code: 'cr02' },
      { search: { code: 'eemf' }, code: 'eemf' },
      { search: { code: 'nicole' }, code: 'nicole' },
      { search: { code: 'familyfun' }, code: 'familyfun' },
    ] as const;
    for (const { search, code } of cases) {
      const html = renderToStaticMarkup(
        await LandingPage({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve(search),
        }),
      );
      expect(html, JSON.stringify(search)).toContain(`href="/text?s=${code}"`);
    }
    vi.unstubAllEnvs();
  });

  it('never renders a dead sms: link, and the header falls back to email', () => {
    const html = render({ number: '' });
    expect(html).not.toContain('href="sms:');
    expect(html).toContain('href="mailto:aloha@villagehale.com"');
    expect(html).toContain('Library playgroup');
  });
});
