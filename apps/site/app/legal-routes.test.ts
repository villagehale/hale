import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PrivacyPage, {
  generateMetadata as privacyGenerateMetadata,
} from './[locale]/privacy/page.js';
import TermsPage, { generateMetadata as termsGenerateMetadata } from './[locale]/terms/page.js';
import sitemap from './sitemap.js';

const EN = () => ({ params: Promise.resolve({ locale: 'en' as const }) });

/**
 * B-legal (VIL-250 · M14) — terms and privacy get canonical homes on the
 * marketing domain, in the landing's design system. The copy migrated verbatim
 * from the app's pages (a legal-copy change is its own change) with exactly one
 * planned addition: the SMS-transit disclosure from Technical Design §7, which
 * has to exist. The former Twilio soft-launch is why the page was written.
 *
 * The routes ship noindexed. That first held back a second indexable copy of a
 * live policy; since VIL-256 made app.villagehale.com/{terms,privacy} permanent
 * 308s here these are the only copies, and the noindex now simply holds with the
 * rest of the dark marketing pivot until the flip. The footer links them either
 * way — noindex is not unreachable.
 */

const termsHtml = renderToStaticMarkup(await TermsPage(EN()));
const privacyHtml = renderToStaticMarkup(await PrivacyPage(EN()));
const termsMetadata = await termsGenerateMetadata(EN());
const privacyMetadata = await privacyGenerateMetadata(EN());

/** Every TOC target must exist in the body — a dead anchor in a policy is a broken policy. */
function danglingAnchors(html: string): string[] {
  const targets = [...html.matchAll(/href="#([a-z-]+)"/g)].flatMap((m) => (m[1] ? [m[1]] : []));
  return [...new Set(targets)].filter((id) => !html.includes(`id="${id}"`));
}

/** The prefixed locales — English is the unprefixed default, so it has nothing to
 * escape from. A policy body link that skips localeHref drops a /fr or /zh reader
 * into the English document mid-sentence. */
const PREFIXED = ['fr', 'zh'] as const;

function assertEveryInternalHrefIsPrefixed(html: string, locale: (typeof PREFIXED)[number]) {
  for (const href of [...html.matchAll(/href="(\/[a-z/-]*)"/g)]) {
    expect(href[1], `${href[1]} is not prefixed for /${locale}`).toMatch(
      new RegExp(`^/${locale}(/|$)`),
    );
  }
}

describe('legal routes (unlinked until the flip)', () => {
  it('are noindex, nofollow while the app still serves the canonical copy', () => {
    expect(termsMetadata.robots).toEqual({ index: false, follow: false });
    expect(privacyMetadata.robots).toEqual({ index: false, follow: false });
  });

  it('claim their own canonical rather than inheriting the homepage’s', () => {
    expect(termsMetadata.alternates?.canonical).toBe('/terms');
    expect(privacyMetadata.alternates?.canonical).toBe('/privacy');
  });

  it('do not inherit the homepage preview that says data stays in Canada', () => {
    for (const metadata of [termsMetadata, privacyMetadata]) {
      expect(metadata.description).not.toContain('stays in Canada');
      expect(metadata.description).not.toContain('stored in Canada');
      expect(
        metadata.openGraph && 'description' in metadata.openGraph
          ? metadata.openGraph.description
          : '',
      ).not.toContain('stays in Canada');
      expect(
        metadata.twitter && 'description' in metadata.twitter ? metadata.twitter.description : '',
      ).not.toContain('stays in Canada');
    }
  });

  it('are absent from the sitemap', () => {
    for (const entry of sitemap()) {
      expect(entry.url.endsWith('/terms')).toBe(false);
      expect(entry.url.endsWith('/privacy')).toBe(false);
    }
  });

  it('carry no signup funnel', () => {
    for (const html of [termsHtml, privacyHtml]) {
      expect(html).not.toContain('/onboarding');
      expect(html).not.toContain('Get started');
    }
  });

  it('wears the shared header and footer, including the quiet sign-in', () => {
    for (const html of [termsHtml, privacyHtml]) {
      expect(html).toContain('<header');
      expect(html).toContain('<footer');
      expect(html).toContain('href="https://app.villagehale.com/sign-in"');
      expect(html).not.toContain('/onboarding');
      expect(html).not.toContain('Get started');
    }
  });
});

describe('legal pages (long-form shell)', () => {
  it('give each page a table of contents whose every link lands on a real section', () => {
    for (const html of [termsHtml, privacyHtml]) {
      expect(html).toContain('On this page');
      expect(danglingAnchors(html)).toEqual([]);
    }
  });

  it('cross-link the two policies', () => {
    expect(termsHtml).toContain('href="/privacy"');
    expect(privacyHtml).toContain('href="/terms"');
  });

  it('dates both policies on the Toronto day the text was last edited', async () => {
    // Hard-coded calendar day, formatted in America/Toronto, so a UTC day
    // boundary cannot move it to the day before.
    expect(privacyHtml).toContain('Last updated November 30, 2026');
    expect(termsHtml).toContain('Last updated December 1, 2026');
    expect(termsHtml).not.toContain('November 30, 2026');
    const fr = { params: Promise.resolve({ locale: 'fr' as const }) };
    const zh = { params: Promise.resolve({ locale: 'zh' as const }) };
    const frPrivacy = renderToStaticMarkup(await PrivacyPage(fr));
    const frTerms = renderToStaticMarkup(await TermsPage(fr));
    const zhPrivacy = renderToStaticMarkup(await PrivacyPage(zh));
    const zhTerms = renderToStaticMarkup(await TermsPage(zh));
    expect(frPrivacy).toContain('Dernière mise à jour le 30 novembre 2026');
    expect(frTerms).toContain('Dernière mise à jour le 1 décembre 2026');
    expect(zhPrivacy).toContain('最后更新于 2026年11月30日');
    expect(zhTerms).toContain('最后更新于 2026年12月1日');
  });

  it('tells parents Hale changes without calling it early', () => {
    expect(termsHtml).toContain('Hale changes over time. We may add, change, or withdraw features');
    expect(termsHtml).not.toContain('Hale is early');
  });

  it('describes the Meta Purchase event without founding wording', () => {
    expect(privacyHtml).toContain('A paid checkout sends a Purchase event');
    expect(privacyHtml).not.toMatch(/founding/i);
  });

  it('names exactly the Google scopes the connect flow asks for, and no Drive', () => {
    expect(privacyHtml).toContain('<code>gmail.readonly</code>');
    expect(privacyHtml).toContain('<code>calendar.events.owned.readonly</code>');
    expect(privacyHtml).not.toContain('<code>calendar.readonly</code>');
    expect(privacyHtml).not.toContain('drive.readonly');
    expect(privacyHtml).not.toContain('Google Drive (optional)');
  });

  it('does not carry a good-faith notice on either policy', async () => {
    const fr = { params: Promise.resolve({ locale: 'fr' as const }) };
    const zh = { params: Promise.resolve({ locale: 'zh' as const }) };
    const pages = [
      termsHtml,
      privacyHtml,
      renderToStaticMarkup(await TermsPage(fr)),
      renderToStaticMarkup(await PrivacyPage(fr)),
      renderToStaticMarkup(await TermsPage(zh)),
      renderToStaticMarkup(await PrivacyPage(zh)),
    ];
    const phrase = (parts: readonly string[]) => parts.join('');
    for (const html of pages) {
      expect(html).not.toContain(phrase(['not legal ', 'advice']));
      expect(html).not.toContain(phrase(['bonne ', 'foi']));
      expect(html).not.toContain(phrase(['avis ', 'juridique']));
      expect(html).not.toContain(phrase(['不构成法律', '建议']));
      expect(html).not.toContain(phrase(['qual', 'ified ', 'law', 'yer']));
      expect(html).not.toContain(phrase(['avo', 'cat']));
      expect(html).not.toContain(phrase(['\u5f8b', '\u5e08']));
    }
  });
});

describe('terms sale-price renewal line (VIL-879)', () => {
  const EN =
    'If you join on a sale price, the first year is billed at that sale price. The plan then renews on its own each year at the regular price shown on the pricing page. We send a reminder before it renews. The refund policy in this section is unchanged.';
  const FR =
    'Si vous prenez un prix des soldes, la première année est facturée à ce prix des soldes. Le forfait se renouvelle ensuite de lui-même chaque année au prix habituel indiqué sur la page des tarifs. Nous envoyons un rappel avant le renouvellement. La politique de remboursement de cette section reste inchangée.';
  const ZH =
    '如果您以特惠价加入，第一年按该特惠价计费。之后方案按价格页所示的常规价格每年自动续订。续订前我们会发送提醒。本节的退款政策不变。';

  it('names first-year billing, yearly renewal at the regular price, a reminder, and the existing refund', async () => {
    expect(termsHtml).toContain(EN);
    expect(termsHtml).toContain('Full refund anytime if it’s not for you.');
    const fr = { params: Promise.resolve({ locale: 'fr' as const }) };
    const zh = { params: Promise.resolve({ locale: 'zh' as const }) };
    expect(renderToStaticMarkup(await TermsPage(fr))).toContain(FR);
    expect(renderToStaticMarkup(await TermsPage(zh))).toContain(ZH);
  });
});

describe('terms (migrated verbatim)', () => {
  it('keeps the approval model, the AI disclaimer, and Ontario governing law', () => {
    expect(termsHtml).toContain('It does not pay, and it does not send email in your name.');
    expect(termsHtml).toContain(
      'Hale is not a substitute for professional advice. It does not provide medical, legal,',
    );
    expect(termsHtml).toContain('governed by the laws of the Province of Ontario');
    expect(termsHtml).toContain('Village Hale Technologies Inc.');
  });

  /**
   * The terms were written before the messaging-first pivot and before dual auth,
   * so the governing document for a texting product described a Google-only
   * sign-in and never mentioned texting at all — a contradiction a reader hits
   * two clicks after the homepage. These pin the corrections; each one maps to a
   * shipped fact (SMS is the product surface, sign-in is the phone number plus a
   * one-time code, telling Hale to stop ends the conversation, carrier rates are
   * the reader's).
   */
  it('governs the product that actually exists — an assistant you reach by text, not a Google-only app', () => {
    expect(termsHtml).not.toContain('You sign in through Google.');
    expect(termsHtml).not.toContain('passive, event-driven assistant');
    expect(termsHtml).toContain('an assistant you reach by iMessage or text message');
    expect(termsHtml).not.toContain('an AI agent');
    expect(termsHtml).not.toContain('an AI service');
    expect(termsHtml).not.toContain('helps carry them out');
    expect(termsHtml).toContain(
      'you use the phone number you text from and a one-time code we send to it',
    );
    expect(termsHtml).not.toContain('a Google account or an email address and password');
    // Agreement is reachable without an account, because most families never make one.
    expect(termsHtml).toContain('By texting Hale, creating an account, or otherwise using Hale');
  });

  it('carries the text-channel terms that lived only in the privacy policy', () => {
    expect(termsHtml).toContain('Just tell Hale to stop, in any words, and the messages stop');
    expect(termsHtml).toContain('Standard message and data rates from your mobile carrier apply');
    expect(termsHtml).toContain('Hale texts only people who texted it first');
    expect(termsHtml).toContain(
      'Anyone can tell Hale to stop, in any words, and it stops right away',
    );
    expect(termsHtml).toContain('Text messages and carrier rates');
    expect(termsHtml).toContain('id="text-messages"');
  });

  it('does not teach an opt-out keyword on any locale', async () => {
    for (const locale of ['en', 'fr', 'zh'] as const) {
      const props = { params: Promise.resolve({ locale }) };
      for (const html of [
        renderToStaticMarkup(await TermsPage(props)),
        renderToStaticMarkup(await PrivacyPage(props)),
      ]) {
        expect(html).not.toContain('STOP');
        expect(html.toLowerCase()).not.toContain('reply help');
        expect(html).toContain('tell Hale to stop, in any words');
      }
    }
  });

  it('keeps every internal link inside the reader’s locale', async () => {
    // /fr/terms used to drop a reader into the English policy mid-document,
    // because two hrefs were hardcoded while every other link went through
    // localeHref. The pin is that NO raw href escapes the helper — widened to
    // every prefixed locale in the 2026-08-20 rebuild, which added four more
    // body links to a document that had two.
    for (const locale of PREFIXED) {
      const html = renderToStaticMarkup(await TermsPage({ params: Promise.resolve({ locale }) }));
      assertEveryInternalHrefIsPrefixed(html, locale);
      // Positive control: the document really does link out internally.
      expect(html).toContain(`href="/${locale}/privacy"`);
    }
  });
});

describe('privacy (migrated verbatim, plus the SMS-transit disclosure)', () => {
  it('describes web sign-in as the phone number and a one-time code', () => {
    expect(privacyHtml).toContain(
      'The phone number you text from, which is also how you sign in to the web app with a one-time code.',
    );
    expect(privacyHtml).not.toContain('email address and password you register');
  });

  it('says the main database is hosted in Canada and names no city', () => {
    expect(privacyHtml).toContain('redacted from parents by default');
    expect(privacyHtml).toContain('main database is hosted in Canada');
    expect(privacyHtml).toContain('may process data outside Canada, mainly in the United States');
    expect(privacyHtml).not.toContain('Toronto');
    expect(privacyHtml).not.toContain('stored in Canada');
    expect(privacyHtml).not.toContain('stays in Canada');
    expect(privacyHtml).not.toContain('ca-central-1');
    expect(privacyHtml).toContain('Office of the Privacy Commissioner of Canada');
    expect(privacyHtml).toContain('privacy@villagehale.com');
  });

  it('gates marketing analytics on the cookie banner and does not call Speed Insights cookieless', () => {
    expect(privacyHtml).toContain('Turn off');
    expect(privacyHtml).toContain('No thanks');
    expect(privacyHtml).toContain('Global Privacy Control');
    expect(privacyHtml).toContain('does not show this banner');
    expect(privacyHtml).toContain('Cookie settings');
    expect(privacyHtml).toContain('Strictly necessary storage');
    expect(privacyHtml).toContain(
      'Vercel Speed Insights runs on the public website without a consent choice',
    );
    expect(privacyHtml).not.toContain('Speed Insights sets no cookies');
  });

  /**
   * VIL-147 · this page is a legal promise, so it may only describe teen controls
   * that actually exist. Each assertion maps to shipped behaviour in apps/web:
   * teen assent before anything opens and the bounded window (isTeenGrantActive,
   * MAX_GRANT_WINDOW_MS = 7 days), the 24h escalation (SAFETY_ESCALATION_WINDOW_MS),
   * and the two honest limits — in-app only (teen-access-outbound.test.ts) and the
   * undelivered teen notification (undeliverableTeenNotifier). If a control is ever
   * removed, this fails before the copy can keep claiming it.
   */
  it('describes only the teen access controls that are actually built', () => {
    expect(privacyHtml).toContain('only if the teen agrees');
    expect(privacyHtml).toContain('at most seven days');
    expect(privacyHtml).toContain('credible risk of harm');
    expect(privacyHtml).toContain('24 hours');
    expect(privacyHtml).toContain('access is only ever in-app');
    // The honest v1 state: a teen cannot be reached, so nothing can be granted yet.
    // If a future change enables activation, this assertion must be removed on
    // purpose — the copy can never quietly outrun the implementation again.
    expect(privacyHtml).toContain('a child’s record holds no contact details');
    expect(privacyHtml).toContain('not used to tell a teen about a privacy request');
    expect(privacyHtml).toContain('no request can be granted yet');
    expect(privacyHtml).toContain('it is policy, not a button');
    // And it must no longer use the old blanket "planned" hedge.
    expect(privacyHtml).not.toContain('not yet available');
  });

  it('discloses that SMS is not end-to-end encrypted and transits carriers and Linq', () => {
    expect(privacyHtml).toContain('not end-to-end encrypted');
    expect(privacyHtml).toContain('Linq');
    expect(privacyHtml).not.toContain('Twilio');
  });

  it('names what is held back from a text message by design', () => {
    expect(privacyHtml).toContain('names the task, never the condition');
    expect(privacyHtml).toContain(
      'just tell Hale to stop, in any words, and we stop, immediately, until you ask us to start again',
    );
  });

  it('lists the SMS section in the table of contents', () => {
    expect(privacyHtml).toContain('href="#sms"');
    expect(privacyHtml).toContain('id="sms"');
  });
});

/**
 * 2026-08-20 · both policies were rebuilt on the CC0 General-Legal templates
 * (templates/terms-of-use and templates/privacy-policy-gdpr) used as STRUCTURAL
 * scaffolds only — section architecture and drafting patterns, never facts.
 *
 * Both templates are drafted for a US company, and that is the hazard this block
 * exists for. The terms ship a JAMS/DecisionLayer arbitration agreement, a jury
 * and class-action waiver, a California Civil Code §1542 release and five
 * state-specific notices; the privacy policy ships a CCPA notice-at-collection, a
 * state privacy rights notice, and a GDPR "Notice to European users" built on
 * legal bases and data subjects. Every one of those would read as binding on an
 * Ontario parent who has none of those rights and is owed different ones, so an
 * artifact imported by accident is a shipping legal defect rather than a typo.
 *
 * Absence tests fail open, so each list below is paired with the positive that
 * must stand in its place — the pin cannot pass on an empty or half-rendered page.
 */
describe('the policies are Canadian — no US or EU artifact survived the templates', () => {
  const both = Object.entries({ terms: termsHtml, privacy: privacyHtml });

  function refuse(html: string, page: string, artifacts: readonly string[]) {
    for (const artifact of artifacts) {
      expect(html.toLowerCase(), `${page} imported "${artifact}" from the template`).not.toContain(
        artifact.toLowerCase(),
      );
    }
  }

  it('imports no US dispute-resolution machinery', () => {
    for (const [page, html] of both) {
      refuse(html, page, [
        'arbitration',
        'arbitrator',
        'class action',
        'jury',
        'JAMS',
        'DecisionLayer',
        'Federal Arbitration Act',
        'small claims',
      ]);
    }
    // Positive control: disputes ARE addressed — they go to the Ontario courts.
    expect(termsHtml).toContain('courts of the Province of Ontario');
  });

  it('imports no US state-privacy notice', () => {
    for (const [page, html] of both) {
      refuse(html, page, [
        'CCPA',
        'CPRA',
        'California',
        'Nevada',
        'Virginia',
        'Colorado',
        'Connecticut',
        'Shine the Light',
        'export control',
      ]);
    }
    // The browser setting is named on purpose. Both sites honor it. It is not a
    // state-privacy notice, which is what the rest of this list still refuses.
    expect(privacyHtml).toContain('Do Not Track setting');
    // Positive control: a rights framework IS named, and it is the Canadian one.
    expect(privacyHtml).toContain('PIPEDA');
    expect(privacyHtml).toContain('Law 25');
    expect(privacyHtml).toContain('CASL');
  });

  it('speaks PIPEDA, not GDPR', () => {
    for (const [page, html] of both) {
      refuse(html, page, [
        'data subject',
        'legal basis',
        'legal bases',
        'legitimate interest',
        'GDPR',
        'supervisory authority',
        'data protection officer',
      ]);
    }
    // Positive control: the PIPEDA vocabulary that replaces it, and the regulators
    // a Canadian reader can actually complain to.
    expect(privacyHtml).toContain('meaningful consent');
    expect(privacyHtml).toContain('Office of the Privacy Commissioner of Canada');
    expect(privacyHtml).toContain('Commission d');
  });
});

/**
 * The structure the template supplied and the old terms did not have: a licence
 * grant, an ownership clause, the privacy policy incorporated by reference with a
 * conflict rule, a survival list, and a forum to go with the governing law. Each
 * one was a genuine hole — the previous terms named Ontario law but no Ontario
 * court, and never said who owned what.
 */
describe('terms — the scaffold the template supplies, filled with Hale facts', () => {
  it('grants a licence and states who owns what', () => {
    expect(termsHtml).toContain('id="licence"');
    expect(termsHtml).toContain('id="ownership"');
    // Your family's content stays yours — the inverse of the template's default.
    expect(termsHtml).toContain('belongs to your family');
  });

  it('incorporates the Privacy Policy and says which document wins', () => {
    expect(termsHtml).toContain('id="privacy"');
    expect(termsHtml).toContain('the Privacy Policy governs');
  });

  it('names an Ontario forum, not only Ontario law', () => {
    expect(termsHtml).toContain('governed by the laws of the Province of Ontario');
    expect(termsHtml).toContain('courts of the Province of Ontario');
  });

  it('says what survives the end of the agreement', () => {
    expect(termsHtml).toContain('id="general"');
    expect(termsHtml).toContain('survive');
  });
});

/**
 * The privacy template's three best patterns, in PIPEDA vocabulary: collection
 * organised by SOURCE, use organised by PURPOSE (PIPEDA Principle 2 asks for
 * exactly that), and sharing organised by RECIPIENT rather than only by named
 * vendor. The recipient view is what exposed the gap: consent_records has carried
 * caregiver_access_grant, mcp_third_party_model and village_intro rows — three
 * disclosures of a family's data to someone outside it — while the policy
 * described only sub-processors.
 */
describe('privacy — the scaffold the template supplies, in PIPEDA vocabulary', () => {
  it('states purposes and the consent Hale relies on', () => {
    expect(privacyHtml).toContain('id="why-we-use-it"');
    expect(privacyHtml).toContain('meaningful consent');
  });

  it('describes sharing by recipient, not only the sub-processor list', () => {
    expect(privacyHtml).toContain('id="how-we-share"');
    expect(privacyHtml).toContain('id="sub-processors"');
    // The three cross-household disclosures the ledger records and the policy
    // used to be silent about.
    expect(privacyHtml).toContain('caregiver');
    expect(privacyHtml).toContain('both households have said yes');
    expect(privacyHtml).toContain('A tool you connect');
    expect(privacyHtml).not.toContain('carrying it out');
    expect(privacyHtml.toLowerCase()).not.toContain('another assistant');
  });

  it('separates the rights the law gives you from the switches in the product', () => {
    expect(privacyHtml).toContain('id="your-rights"');
    expect(privacyHtml).toContain('id="your-choices"');
  });

  it('names what is read from each connected source, and what it is read for', () => {
    // PIPEDA purpose limitation is per-source and per-use, not one paragraph: a
    // parent connecting Gmail is owed the fields Hale reads off a message and the
    // reason, in the same breath.
    expect(privacyHtml).toContain('the subject, the sender, the first line');
    expect(privacyHtml).toContain('an event’s title, its notes, start, end, place');
    expect(privacyHtml).not.toContain('How it went');
    expect(privacyHtml).not.toContain('evening question');
  });

  it('names EVERY field the sync really ingests, per source, derived from the sync', () => {
    // A policy that lists four of the five fields a connector collects is an
    // understatement of collection, which is the PIPEDA defect this section
    // exists to prevent — and it happened: the Calendar block listed title,
    // start, end and place and omitted `description`, the one field that
    // routinely carries meeting links and other people's names.
    //
    // So the list is not typed here either. The payload keys come out of
    // `syncGoogleCalendar` / `syncGmail` themselves, and a field added there
    // fails this test until someone decides what to call it for a reader.
    // The landing makes the shorter version of the same promise in its own
    // copy. A shared module under lib/ would be a runtime `readFileSync` into
    // apps/web that a component could one day import.
    const sync = readFileSync(
      fileURLToPath(new URL('../../web/lib/integrations/sync.ts', import.meta.url)),
      'utf8',
    );
    const payloadKeys = (source: 'gcal' | 'gmail'): string[] => {
      const body = new RegExp(
        `ingested\\('${source}', connection\\.familyId, \\{([\\s\\S]*?)\\}`,
      ).exec(sync)?.[1];
      if (body === undefined) throw new Error(`apps/web moved the ${source} ingest payload`);
      return [...body.matchAll(/^\s{6,}(\w+)[,:]/gm)].map((m) => m[1] as string);
    };

    /** Each ingested field and the words the policy uses for it. `id` is the
     * provider's own handle for the row and names no new fact about a family,
     * so it is deliberately unnamed rather than accidentally missing. */
    const NAMED: Record<'gcal' | 'gmail', Record<string, string | null>> = {
      gcal: {
        id: null,
        summary: 'title',
        description: 'notes',
        location: 'place',
        start: 'start',
        end: 'end',
      },
      gmail: { id: null, subject: 'subject', from: 'sender', snippet: 'first line' },
    };
    const block = (label: string): string => {
      const found = new RegExp(`<li><strong>${label}\\.</strong>([\\s\\S]*?)</li>`).exec(
        privacyHtml,
      )?.[1];
      if (found === undefined) throw new Error(`the ${label} purpose block does not render`);
      return found;
    };

    for (const [source, li] of [
      ['gcal', 'Calendar \\(optional\\)'],
      ['gmail', 'Gmail \\(optional\\)'],
    ] as const) {
      expect(payloadKeys(source).sort(), `${source} ingest`).toEqual(
        Object.keys(NAMED[source]).sort(),
      );
      const text = block(li);
      for (const [field, words] of Object.entries(NAMED[source])) {
        if (words === null) continue;
        expect(text, `${source}.${field} is collected and must be named`).toContain(words);
      }
    }
  });

  it('states no retention promise for the Gmail envelope, because nothing purges it', () => {
    // Checked against the code before this block was written: `syncGmail` reads
    // messageId, subject, from, snippet and receivedAt into `events.payload`, a
    // jsonb column with no TTL, and NOTHING in apps/web or packages issues a
    // delete against the events table — the only erasure is the families cascade
    // when an account is erased. A retention sentence a public privacy page makes
    // and the code does not keep is a worse defect than any wording above it, so
    // the Gmail block says what is read and why, and says nothing about how long
    // it is held. (The account-level erasure is stated where it is true, under
    // residency and retention.)
    // Scoped to the Gmail <li> alone. The evening-question note is not on this page.
    const gmail =
      /<li><strong>Gmail \(optional\)\.<\/strong>([\s\S]*?)<\/li>/.exec(privacyHtml)?.[1] ?? '';
    expect(gmail, 'the Gmail purpose block must render').toContain(
      'the subject, the sender, the first line',
    );
    expect(gmail, 'the Gmail purpose block must say what it is read for').toContain('Why:');
    for (const promise of ['deleted', 'discarded', 'kept', 'retain', 'days', 'as long as']) {
      expect(gmail, `${promise} must not appear in the Gmail block`).not.toContain(promise);
    }
    // Positive control: a retention promise IS made elsewhere on this page, so the
    // absence above is a claim withheld rather than a page that never mentions retention.
    expect(privacyHtml).toContain('within 30 days');
  });

  it('opens no purpose block for a purpose nothing serves', () => {
    // A purpose statement for an unbuilt feature is the same defect as a landing
    // claim for one. Shared reviews arrive with their code.
    //
    // TRAVEL IS THE ONE DELIBERATE EXCEPTION, and it is not a softening of the rule —
    // it is the rule's own source. PIPEDA Principle 2 asks the purpose to be identified
    // BEFORE the collection, and reading a booking email is a new purpose; so the
    // sentence ships ahead of the code that reads one, rather than beside it. The block
    // below is what makes that shippable-ahead honest: it describes a collection that
    // has not started and states what is never kept.
    for (const unbuilt of ['shared reviews', 'what other families thought']) {
      expect(privacyHtml, `${unbuilt} must not have a purpose block`).not.toContain(unbuilt);
    }
    // Positive control: the page DOES carry per-source purpose blocks.
    expect(privacyHtml).toContain('Calendar (optional)');
  });

  it('identifies the travel-brief purpose, and what a booking email does NOT yield', () => {
    // The purpose itself, in the "Why we use it" list PIPEDA Principle 2 asks for.
    expect(privacyHtml).toContain('Travel briefs.');
    // And the collection sentence beside the connected-services paragraph. It names the
    // three things that are never stored, because a purpose statement that says only
    // what IS kept reads as open-ended to the parent who has to consent to it.
    expect(privacyHtml).toContain(
      'the destination city and the dates only; we never store the message, the ' +
        'confirmation number, or what the trip cost',
    );
  });

  it('states plainly that no decision is made by machine alone (Law 25)', () => {
    expect(privacyHtml).toContain('No decision about your family is made by automated processing');
  });

  it('keeps every internal link inside the reader’s locale', async () => {
    // The same pin the terms carry, which the privacy policy did not need until
    // this rebuild: it had no body links at all, and now links to the terms twice.
    for (const locale of PREFIXED) {
      const html = renderToStaticMarkup(await PrivacyPage({ params: Promise.resolve({ locale }) }));
      assertEveryInternalHrefIsPrefixed(html, locale);
      // Positive control: the document really does link out internally.
      expect(html).toContain(`href="/${locale}/terms"`);
    }
  });
});
