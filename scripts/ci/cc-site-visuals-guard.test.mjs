import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ccSiteVisualsReason,
  hasEventWiringEscape,
  isCcHeadRef,
  isEventWiringPath,
  isVisibleSitePath,
  parseFileList,
} from './cc-site-visuals-guard.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cc-site-visuals-guard.mjs');

const ccPr = {
  eventName: 'pull_request',
  headRef: 'cc/vil-863-pricing-events',
  title: 'feat(site): add a pricing variant property',
  body: '',
  labels: [],
};

describe('isCcHeadRef', () => {
  it('recognizes the cc/ branch convention, including a refs prefix and case', () => {
    expect(isCcHeadRef('cc/vil-861-early-tap')).toBe(true);
    expect(isCcHeadRef('CC/A-TAP-FROM-HOME')).toBe(true);
    expect(isCcHeadRef('refs/heads/cc/one-event')).toBe(true);
    expect(isCcHeadRef('  cc/spacing  ')).toBe(true);
  });

  it('leaves Noah and other prefixes alone', () => {
    for (const ref of [
      'noah/vil-865-homepage-example-threads',
      'cursor/pricing-phone-buy-2e06',
      'cursor/site-copy-honesty-1daa',
      'fix/checkout-session-id-unlocks-nothing',
      'feat/group-scenes-proven',
      'docs/cc-handoff',
      'ccc/not-this',
      'feat/cc-something',
      '',
    ]) {
      expect(isCcHeadRef(ref)).toBe(false);
    }
  });
});

describe('isVisibleSitePath and isEventWiringPath', () => {
  it('blocks pages, layouts, components, CSS, copy, and assets', () => {
    for (const file of [
      'apps/site/app/[locale]/page.tsx',
      'apps/site/app/[locale]/pricing/page.tsx',
      'apps/site/app/[locale]/layout.tsx',
      'apps/site/app/[locale]/faq/page.tsx',
      'apps/site/app/globals.css',
      'apps/site/app/promo.css',
      'apps/site/app/redesign.css',
      'apps/site/postcss.config.mjs',
      'apps/site/messages/en.json',
      'apps/site/messages/fr.json',
      'apps/site/messages/zh.json',
      'apps/site/components/redesign/imessage-ui.tsx',
      'apps/site/components/checkout/checkout-pending.tsx',
      'apps/site/public/og.png',
      'apps/site/app/icon.png',
      'apps/site/app/fonts/figtree-latin-wght-normal.woff2',
      'apps/site/app/og/[card]/route.tsx',
    ]) {
      expect(isVisibleSitePath(file)).toBe(true);
      expect(isEventWiringPath(file)).toBe(false);
    }
  });

  it('allowlists analytics modules and components', () => {
    for (const file of [
      'apps/site/lib/analytics/events.ts',
      'apps/site/lib/analytics/pricing-headline.ts',
      'apps/site/lib/analytics/posthog-provider.tsx',
      'apps/site/app/api/analytics/consent/route.ts',
      'apps/site/app/api/analytics/meta-lead/route.ts',
      'apps/site/components/landing-scroll-analytics.tsx',
      'apps/site/components/pricing-tap-analytics.tsx',
    ]) {
      expect(isEventWiringPath(file)).toBe(true);
      expect(isVisibleSitePath(file)).toBe(false);
    }
  });

  it('leaves tests, API routes, and other non-visual site files alone', () => {
    for (const file of [
      'apps/site/app/landing.test.ts',
      'apps/site/app/[locale]/pricing/pricing-headline.test.ts',
      'apps/site/components/funnel-analytics.test.ts',
      'apps/site/lib/analytics/events.test.ts',
      'apps/site/app/api/checkout/route.ts',
      'apps/site/lib/billing/checkout-success.ts',
      'apps/site/middleware.ts',
      'apps/site/package.json',
      'apps/site/README.md',
      'CLAUDE.md',
      'apps/web/app/page.tsx',
    ]) {
      expect(isVisibleSitePath(file)).toBe(false);
    }
  });
});

describe('hasEventWiringEscape', () => {
  it('accepts a VIL ticket in the title or body, or the site-event-wiring label', () => {
    expect(hasEventWiringEscape({ title: 'feat(site): wire the headline (VIL-863)' })).toBe(true);
    expect(hasEventWiringEscape({ body: 'Adds the variant property.\n\nVIL-863' })).toBe(true);
    expect(hasEventWiringEscape({ labels: ['SITE-EVENT-WIRING'] })).toBe(true);
    expect(hasEventWiringEscape({ labels: [' site-event-wiring '] })).toBe(true);
    expect(hasEventWiringEscape({ title: 'feat(site): wire the headline' })).toBe(false);
    expect(hasEventWiringEscape({ labels: ['site-event-wiring-later'] })).toBe(false);
    expect(hasEventWiringEscape({ body: 'village ticket 863' })).toBe(false);
  });
});

describe('ccSiteVisualsReason', () => {
  it('blocks a cc/ branch that changes visible site files', () => {
    const reason = ccSiteVisualsReason({
      ...ccPr,
      files: ['apps/site/messages/en.json', 'apps/site/app/[locale]/page.tsx'],
    });
    expect(reason).toMatch(/^cc site visuals: marketing-site visuals and copy are owned by Noah and Sloane/);
    expect(reason).toContain('apps/site/messages/en.json');
    expect(reason).toContain('apps/site/app/[locale]/page.tsx');
    expect(reason?.includes('\n')).toBe(false);
  });

  it('blocks event wiring on a cc/ branch with no ticket and no label', () => {
    expect(
      ccSiteVisualsReason({
        ...ccPr,
        files: ['apps/site/lib/analytics/events.ts'],
      }),
    ).toBe(
      'cc site visuals: event wiring under apps/site needs a VIL ticket in the title or body, or the site-event-wiring label.',
    );
  });

  it('allows event wiring when a ticket or the escape label is present', () => {
    expect(
      ccSiteVisualsReason({
        ...ccPr,
        title: 'feat(site): add the pricing variant (VIL-863)',
        files: ['apps/site/lib/analytics/pricing-headline.ts'],
      }),
    ).toBeNull();
    expect(
      ccSiteVisualsReason({
        ...ccPr,
        labels: ['site-event-wiring'],
        files: ['apps/site/components/landing-scroll-analytics.tsx'],
      }),
    ).toBeNull();
  });

  it('still blocks visuals even when the escape label or a ticket is present', () => {
    const reason = ccSiteVisualsReason({
      ...ccPr,
      title: 'VIL-863',
      labels: ['site-event-wiring'],
      files: ['apps/site/lib/analytics/events.ts', 'apps/site/messages/en.json'],
    });
    expect(reason).toContain('apps/site/messages/en.json');
    expect(reason).not.toContain('apps/site/lib/analytics/events.ts');
  });

  it('does not flag Noah site PRs, non-cc branches, pushes, or non-site files', () => {
    expect(
      ccSiteVisualsReason({
        eventName: 'pull_request',
        headRef: 'noah/vil-865-homepage-example-threads',
        files: ['apps/site/messages/en.json', 'apps/site/app/[locale]/page.tsx'],
      }),
    ).toBeNull();
    expect(
      ccSiteVisualsReason({
        eventName: 'pull_request',
        headRef: 'cursor/pricing-phone-buy-2e06',
        files: ['apps/site/app/redesign.css'],
      }),
    ).toBeNull();
    expect(
      ccSiteVisualsReason({
        eventName: 'push',
        headRef: 'cc/vil-863-pricing-events',
        files: ['apps/site/messages/en.json'],
      }),
    ).toBeNull();
    expect(
      ccSiteVisualsReason({
        ...ccPr,
        files: ['apps/web/lib/billing/flags.ts', 'apps/site/app/landing.test.ts'],
      }),
    ).toBeNull();
  });

  it('fails closed on a cc/ branch when the file list could not be read', () => {
    expect(ccSiteVisualsReason({ ...ccPr, files: [], filesRead: false })).toBe(
      'cc site visuals: could not read the pull request file list.',
    );
    expect(ccSiteVisualsReason({ ...ccPr, files: [], filesRead: true })).toBeNull();
  });
});

describe('parseFileList', () => {
  it('reads one path per line and skips blanks', () => {
    expect(parseFileList('apps/site/messages/en.json\n\n./apps/site/app/page.tsx\n')).toEqual([
      'apps/site/messages/en.json',
      'apps/site/app/page.tsx',
    ]);
    expect(parseFileList('')).toEqual([]);
    expect(parseFileList(undefined)).toEqual([]);
  });
});

describe('cli', () => {
  function run(env) {
    return spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  }

  it('prints one failure line for a cc/ branch that changes copy', () => {
    const result = run({
      GITHUB_EVENT_NAME: 'pull_request',
      PR_HEAD_REF: 'cc/home-copy',
      PR_TITLE: 'copy: rewrite the homepage',
      PR_BODY: '',
      PR_LABELS: '[]',
      PR_FILES: 'apps/site/messages/en.json\n',
    });
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split('\n')).toEqual([
      '::error::cc site visuals: marketing-site visuals and copy are owned by Noah and Sloane (Barton rule, Dec 1). cc PRs may not change: apps/site/messages/en.json.',
    ]);
    expect(result.stdout).toBe('');
  });

  it('exits 0 for a Noah site pull request', () => {
    const result = run({
      GITHUB_EVENT_NAME: 'pull_request',
      PR_HEAD_REF: 'noah/vil-865-homepage-example-threads',
      PR_TITLE: 'copy: fix two awkward lines (VIL-865)',
      PR_BODY: '',
      PR_LABELS: '[]',
      PR_FILES: 'apps/site/messages/en.json\napps/site/app/[locale]/page.tsx\n',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('exits 0 for cc event wiring that names a ticket', () => {
    const result = run({
      GITHUB_EVENT_NAME: 'pull_request',
      PR_HEAD_REF: 'cc/pricing-h1-test',
      PR_TITLE: 'feat(site): the pricing headline is a PostHog A/B test (VIL-863)',
      PR_BODY: 'Adds the variant property only.',
      PR_LABELS: '[]',
      PR_FILES: 'apps/site/lib/analytics/pricing-headline.ts\n',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });
});
