import { type Database, schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECTOR_PROVIDERS } from '~/lib/integrations/google-oauth';
import {
  GOOGLE_CONTENT_PROVIDERS,
  GOOGLE_INTEGRATION_PROVIDER,
  type GoogleContentProvider,
  type ProviderClearance,
  ProviderClearanceError,
  assertClearance,
  clearForProvider,
  googleContentProviderAllowed,
} from './provider-clearance';

/**
 * VIL-556: Google-derived content may reach only GOOGLE_CONTENT_PROVIDERS. The decision
 * lives in ONE module; this file pins each origin's answer, the log a refusal leaves,
 * and that a clearance cannot be forged by a cast or spent on a different provider.
 * The family_state witness on a real schema is provider-clearance.pglite.test.ts.
 */

const ALLOWED = Object.values(GOOGLE_CONTENT_PROVIDERS);
const FAMILY = '00000000-0000-4000-8000-000000000001';
/** A body that must never appear in a refusal log. The function is not given it. */
const EMAIL_BODY = 'Swim lesson moved. Bring the blue towel from the hall closet.';

describe('GOOGLE_CONTENT_PROVIDERS', () => {
  it('names exactly the providers Barton allowed on 2026-12-08', () => {
    expect(GOOGLE_CONTENT_PROVIDERS).toEqual({
      anthropic: 'anthropic',
      jev: 'jev',
      gemini: 'gemini',
      bedrock: 'bedrock',
    });
  });

  it('recognises only those ids', () => {
    for (const provider of ALLOWED) expect(googleContentProviderAllowed(provider)).toBe(true);
    expect(googleContentProviderAllowed('deepseek')).toBe(false);
    expect(googleContentProviderAllowed('gateway:deepseek/deepseek-v4-flash')).toBe(false);
    expect(googleContentProviderAllowed('openai')).toBe(false);
    expect(googleContentProviderAllowed('typesafe-ai/jev')).toBe(false);
  });
});

describe('clearForProvider', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('clears the parent’s own words for a provider that is not on the list', async () => {
    const decision = await clearForProvider({ kind: 'parent_text' }, 'deepseek', 'test stage');
    if (!('cleared' in decision)) throw new Error(`expected cleared, got ${decision.refused}`);
    expect(decision.cleared.basis).toBe('parent_text');
    expect(decision.cleared.provider).toBe('deepseek');
    expect(() => assertClearance(decision.cleared, 'deepseek')).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(ALLOWED)(
    'clears declared Google content for %s and logs nothing',
    async (provider: GoogleContentProvider) => {
      const decision = await clearForProvider({ kind: 'google' }, provider, 'test stage');
      if (!('cleared' in decision)) throw new Error(`expected cleared, got ${decision.refused}`);
      expect(decision.cleared).toMatchObject({ basis: 'allowlisted_provider', provider });
      expect(() => assertClearance(decision.cleared, provider)).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each(['deepseek', 'gateway:unknown-vendor/model', 'openai'])(
    'refuses declared Google content for %s and logs the stage, provider and refusal only',
    async (provider) => {
      expect(await clearForProvider({ kind: 'google' }, provider, 'test stage')).toEqual({
        refused: 'google_derived_input',
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toEqual({
        stage: 'test stage',
        refusal: 'google_derived_input',
        provider,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(EMAIL_BODY);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('subject');
      warn.mockClear();
    },
  );

  it.each([...ALLOWED, 'deepseek'])(
    'refuses an origin the caller cannot prove, including %s',
    async (provider) => {
      expect(await clearForProvider({ kind: 'unproven' }, provider, 'test stage')).toEqual({
        refused: 'origin_unproven',
      });
      expect(warn.mock.calls[0]?.[0]).toEqual({
        stage: 'test stage',
        refusal: 'origin_unproven',
        provider,
      });
      warn.mockClear();
    },
  );

  it.each([...ALLOWED, 'deepseek'])(
    'fails closed when the family witness cannot be read, including %s',
    async (provider) => {
      const database = {
        execute: async () => {
          throw new Error('connection reset');
        },
      } as unknown as Database;
      expect(
        await clearForProvider(
          { kind: 'family_state', database, familyId: FAMILY },
          provider,
          'test stage',
        ),
      ).toEqual({ refused: 'origin_unreadable' });
      expect(warn.mock.calls[0]?.[0]).toEqual({
        stage: 'test stage',
        refusal: 'origin_unreadable',
        provider,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('connection reset');
      warn.mockClear();
    },
  );

  it('fails closed on a witness result it cannot read, rather than clearing', async () => {
    const database = { execute: async () => ({ unexpected: true }) } as unknown as Database;
    expect(
      await clearForProvider(
        { kind: 'family_state', database, familyId: FAMILY },
        'deepseek',
        'test stage',
      ),
    ).toEqual({ refused: 'origin_unreadable' });
  });
});

describe('assertClearance', () => {
  it('rejects a clearance that was cast rather than minted', () => {
    const forged = { basis: 'parent_text', provider: 'jev' } as unknown as ProviderClearance;
    expect(() => assertClearance(forged, 'jev')).toThrow(ProviderClearanceError);
  });

  it('positive control: a minted clearance passes for its provider', async () => {
    const decision = await clearForProvider({ kind: 'parent_text' }, 'jev', 'test stage');
    if (!('cleared' in decision)) throw new Error('expected cleared');
    expect(() => assertClearance(decision.cleared, 'jev')).not.toThrow();
  });

  it('is single-use: the same clearance cannot pass a second time', async () => {
    const decision = await clearForProvider({ kind: 'parent_text' }, 'jev', 'test stage');
    if (!('cleared' in decision)) throw new Error('expected cleared');
    assertClearance(decision.cleared, 'jev');
    expect(() => assertClearance(decision.cleared, 'jev')).toThrow(ProviderClearanceError);
  });

  it('spends a clearance offered to a different provider, so it cannot be reused', async () => {
    const decision = await clearForProvider({ kind: 'google' }, 'jev', 'test stage');
    if (!('cleared' in decision)) throw new Error('expected cleared');
    expect(() => assertClearance(decision.cleared, 'deepseek')).toThrow(ProviderClearanceError);
    expect(() => assertClearance(decision.cleared, 'jev')).toThrow(ProviderClearanceError);
  });
});

describe('GOOGLE_INTEGRATION_PROVIDER', () => {
  it('classifies every integration_provider value, no more and no fewer', () => {
    expect(Object.keys(GOOGLE_INTEGRATION_PROVIDER).sort()).toEqual(
      [...schema.integrationProviderEnum.enumValues].sort(),
    );
  });

  it('counts exactly the Google providers, scaffolded ones included', () => {
    const google = Object.entries(GOOGLE_INTEGRATION_PROVIDER)
      .filter(([, isGoogle]) => isGoogle)
      .map(([provider]) => provider)
      .sort();
    expect(google).toEqual(['gcal', 'gdrive', 'gmail', 'google_classroom', 'google_photos']);
  });

  it('positive control: non-Google providers are not counted', () => {
    expect(GOOGLE_INTEGRATION_PROVIDER.stripe).toBe(false);
    expect(GOOGLE_INTEGRATION_PROVIDER.outlook).toBe(false);
    expect(GOOGLE_INTEGRATION_PROVIDER.apple_cal).toBe(false);
  });

  it('covers every live Google connector', () => {
    expect(CONNECTOR_PROVIDERS.length).toBeGreaterThan(0);
    for (const provider of CONNECTOR_PROVIDERS) {
      expect(GOOGLE_INTEGRATION_PROVIDER[provider]).toBe(true);
    }
  });
});
