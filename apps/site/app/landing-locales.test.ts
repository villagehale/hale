import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { routing } from '~/i18n/routing.js';
import LandingPage from './[locale]/page.js';

/**
 * French and Chinese use the same redesign as English.
 */

vi.stubEnv('NEXT_PUBLIC_HALE_SMS_NUMBER', '+16475551234');

const HTML = Object.fromEntries(
  await Promise.all(
    routing.locales.map(async (locale) => [
      locale,
      renderToStaticMarkup(await LandingPage({ params: Promise.resolve({ locale }) })),
    ]),
  ),
) as Record<(typeof routing.locales)[number], string>;

function rd(html: string): string {
  const found = html.match(/<div class="rd">[\s\S]*$/);
  return found?.[0] ?? '';
}

describe('every locale renders the redesign', () => {
  it.each(routing.locales)('%s has no homepage question chips and no v4 loop', (locale) => {
    const html = HTML[locale];
    expect(html).not.toContain('class="v4-chip');
    expect(html).not.toContain('class="v4-chips"');
    expect(html).not.toContain('hero_chip');
    expect(html).not.toContain('v4-hero-thread');
    expect(html).not.toContain('v4-thread-cap');
    expect(html).not.toContain('Stouffville');
  });

  it('opens on the approved H1 in each language', () => {
    expect(rd(HTML.en)).toContain('class="h1-lead ');
    expect(rd(HTML.en)).toContain('Hale signs your kids up.');
    expect(rd(HTML.en)).toContain(
      'Swim, skating, camps, and city rec across the US and Canada \u2014 handled over text.',
    );
    expect(rd(HTML.en)).toContain('h1-name');
    expect(rd(HTML.en)).toContain('You just say yes.');
    expect(rd(HTML.en)).not.toContain('Signs your kids up for classes');
    expect(rd(HTML.en)).not.toContain('Near you.');
    expect(rd(HTML.en)).not.toContain('Tonight.');
    expect(HTML.en).toContain('Hale finds swim, skating, art and camp spots that fit.');
    expect(rd(HTML.en)).toContain('From \u201cwe should\u201d to \u201cwe\u2019re in.\u201d');
    expect(HTML.en).not.toContain('From \u201cwe should\u201d<br/>');
    expect(HTML.en).toContain('Library playgroup');
    expect(rd(HTML.fr)).toContain('Hale inscrit tes enfants.');
    expect(rd(HTML.fr)).toContain('Tu n’as qu’à dire oui.');
    expect(rd(HTML.fr)).toContain('Natation, patin, camps et loisirs municipaux');
    expect(rd(HTML.fr)).not.toContain('Un agent IA qui inscrit tes enfants.');
    expect(rd(HTML.fr)).not.toContain('Près de toi.');
    expect(rd(HTML.fr)).not.toContain('Ce soir.');
    expect(rd(HTML.fr)).toContain('De « on devrait »');
    expect(rd(HTML.fr)).toContain('à « on y va ».');
    expect(rd(HTML.fr)).not.toContain('From \u201cwe should\u201d');
    expect(rd(HTML.zh)).toContain('Hale 帮孩子报名。');
    expect(rd(HTML.zh)).toContain('你只要说可以。');
    expect(rd(HTML.zh)).toContain('游泳、滑冰、营和市政活动，美国和加拿大都能办，一条消息就办好。');
    expect(rd(HTML.zh)).not.toContain('会给孩子报名的 AI 家庭智能体。');
    expect(rd(HTML.zh)).not.toContain('就在附近。');
    expect(rd(HTML.zh)).not.toContain('今晚。');
    expect(rd(HTML.zh)).toContain('从“改天吧”');
    expect(rd(HTML.zh)).toContain('到“就这么定了”。');
    expect(rd(HTML.zh)).not.toContain('From \u201cwe should\u201d');
    expect(rd(HTML.zh)).not.toContain('已报名');
  });

  it('uses tu inside the French redesign', () => {
    const body = rd(HTML.fr);
    // « Rendez-vous » is the playdate noun, not the vous pronoun.
    const prose = body.replace(/rendez-vous/gi, '').replace(/&#x27;/g, "'");
    expect(prose).not.toMatch(/\bvous\b/i);
    expect(prose).not.toMatch(/\bvos\b/i);
    expect(prose).not.toMatch(/\bvotre\b/i);
    expect(body).toContain('camp');
  });

  it('keeps the FR and ZH hero and sign-up lines on the English promise', () => {
    const fr = rd(HTML.fr);
    expect(fr).toContain('Natation, patin, camps et loisirs municipaux');
    expect(fr).toContain('Les inscrit.');
    expect(fr).toContain('Hale apprend à connaître ta famille et les garde, saison après saison.');
    expect(fr).toContain('Il surveille plus à la fois.');
    expect(fr).toContain('Tu dis oui, et tu paies.');
    expect(fr).toContain('Texte Hale');
    expect(rd(HTML.en)).toContain(
      'Hale gets to know your family and keeps track, season to season.',
    );
    expect(rd(HTML.en)).toContain('It watches more at once.');
    expect(rd(HTML.en)).not.toContain('Every kid, caregivers included');
    expect(rd(HTML.en)).not.toContain('For the whole crew');
    const zh = rd(HTML.zh);
    expect(zh).toContain('一条消息就办好。');
    expect(zh).toContain('帮他们报名。');
    expect(zh).toContain('Hale 会慢慢了解你家，一季一季都记着。');
    expect(zh).toContain('它同时盯得更多。');
    expect(zh).not.toContain('每个孩子，照顾的人也算上');
    expect(zh).toContain('你说可以，然后你来付款。');
    expect(zh).not.toContain('已报名');
  });
});
