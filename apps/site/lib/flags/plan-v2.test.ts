import { readFileSync } from 'node:fs';
import {
  PLAN_V2_PRICE_ENV_NAMES,
  resetPlanV2ForTests,
  setPlanV2EdgeReaderForTests,
} from '@hale/flags/plan-v2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as llmsTxt } from '~/app/llms.txt/route';
import { PAID_PLANS_LINE } from '~/lib/billing/plain-price';
import { sitePriceSurface } from '~/lib/billing/site-price-surface';
import { H1, HERO_SHARE, ONE_LINER, PAGE_TITLE } from '~/lib/site/narrative';
import { SHARE_CARD_VERSION } from '~/lib/site/share-cards';
import { SALE_PRICE_VALID_UNTIL } from '~/lib/site/structured-data';
import en from '~/messages/en.json';
import { PLAN_V2_SURFACES, type PlanV2Surface, openSitePlanV2, sitePlanV2Surface } from './plan-v2';

const connection = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('next/server', () => ({ connection }));

const SMS_TODAY = readFileSync(
  new URL('../../../../packages/agent/skills/signup-plan-reply.md', import.meta.url),
  'utf8',
);

const memberToday = {
  plus: en.CheckoutSuccess.memberPlus,
  max: en.CheckoutSuccess.memberMax,
};

const WHEN = new Date('2026-12-03T15:00:00.000Z');

function armReady(): void {
  vi.stubEnv('GLOBAL_CONFIG', 'https://global-config.vercel.com/ecfg_test?token=test-token');
  for (const name of PLAN_V2_PRICE_ENV_NAMES) vi.stubEnv(name, 'price_test');
  setPlanV2EdgeReaderForTests(async () => true);
}

async function todayFor(surface: PlanV2Surface): Promise<unknown> {
  switch (surface) {
    case 'site-copy':
      return ONE_LINER;
    case 'site-meta':
      return PAGE_TITLE;
    case 'site-og':
      return HERO_SHARE;
    case 'site-json-ld':
      return { validUntil: SALE_PRICE_VALID_UNTIL, copy: en.Jsonld.orgDescription };
    case 'site-llms':
      return (await llmsTxt()).text();
    case 'site-share-cards':
      return { version: SHARE_CARD_VERSION, title: H1 };
    case 'pricing':
      return sitePriceSurface(WHEN, {});
    case 'checkout-skus':
      return PAID_PLANS_LINE;
    case 'sms-plan':
      return SMS_TODAY;
    case 'success':
      return en.CheckoutSuccess;
    case 'member':
      return memberToday;
    default: {
      const exhaustive: never = surface;
      return exhaustive;
    }
  }
}

beforeEach(() => {
  vi.stubEnv('PLAN_V2_ENABLED', '');
  vi.stubEnv('GLOBAL_CONFIG', '');
  vi.stubEnv('EDGE_CONFIG', '');
});

afterEach(() => {
  resetPlanV2ForTests();
  connection.mockClear();
  vi.unstubAllEnvs();
});

describe('site plan_v2 reader', () => {
  it('reads at request time and does not touch the env flag by name', () => {
    const source = readFileSync(new URL('./plan-v2.ts', import.meta.url), 'utf8');
    expect(source).toContain('connection(');
    expect(source).not.toContain('PLAN_V2_ENABLED');
    expect(source).not.toContain('process.env');
  });

  it("today's pricing surface is still the legacy one", () => {
    expect(sitePriceSurface(WHEN, {})).toBe('legacy');
  });

  it('an env false kills a store that says true', async () => {
    vi.stubEnv('PLAN_V2_ENABLED', 'false');
    setPlanV2EdgeReaderForTests(async () => true);
    expect(await sitePlanV2Surface('pricing', 'legacy')).toBe('legacy');
    expect(connection).toHaveBeenCalled();
  });

  it.each(PLAN_V2_SURFACES)(
    '%s is today while the switch is off and a v2 marker while it is on',
    async (surface) => {
      const today = await todayFor(surface);
      expect(await sitePlanV2Surface(surface, today)).toBe(today);
      expect(connection).toHaveBeenCalled();

      armReady();
      const on = await sitePlanV2Surface(surface, today);
      expect(on).toEqual({ plan: 'v2', surface });
      expect(on).not.toBe(today);
    },
  );

  it('holds today, including when the store would return a marker', async () => {
    const off = await openSitePlanV2();
    expect(off.hold('pricing', 'legacy')).toBe('legacy');
    armReady();
    const on = await openSitePlanV2();
    expect(on.read.enabled).toBe(true);
    expect(on.hold('pricing', 'legacy')).toBe('legacy');
    expect(on.hold('site-copy', 'today')).toBe('today');
  });

  it('pricing and copy surfaces call the reader', () => {
    const files = [
      '../../app/[locale]/page.tsx',
      '../../app/[locale]/pricing/page.tsx',
      '../../app/[locale]/about/page.tsx',
      '../../app/[locale]/checkout/success/page.tsx',
      '../../app/llms.txt/route.ts',
      '../../app/og/[card]/route.tsx',
      '../../app/og/answers/[slug]/route.tsx',
    ];
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source, file).toContain('openSitePlanV2');
    }
  });
});
