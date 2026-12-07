import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCanaryFamilyCacheForTests, setCanaryFamilyLookupForTests } from './canary-tag';
import { flushPosthog, resetPosthogClientsForTests } from './posthog-node';
import { decodeBatch, ours } from './posthog-wire.testkit';
import {
  type AgentError,
  agentExceptionIdentity,
  buildAgentErrorPayload,
  captureAgentError,
  hashFamilyId,
  parentFacingOpsPage,
  resetAgentErrorDedupeForTests,
  resetAnalyticsAbsenceLogForTests,
  setAgentErrorPagerForTests,
  thrownCause,
} from './server-capture';

/**
 * AGENT ERROR TRACKING, and the guarantee that makes it safe to have at all.
 *
 * The lanes these report from are the places Hale is holding a parent's own words: a
 * coach turn, a phone send, a relay call, a trimmed reply, a promised follow-up. So the
 * question is not "does it report" — it is "could a message ever ride out on one".
 *
 * Expected values are derived from the rule (a lane, an enum class, a one-way family
 * digest, nothing else), not from what the builder happens to return.
 */

const FAMILY = 'f0f1f2f3-1111-4111-8111-aaaaaaaaaaaa';

/**
 * A parent's real text, a child's name, a phone number, a provider error string — the
 * things that actually sit in scope at each of these call sites. Every assertion below
 * runs against these, so a leak has to show up as one of them.
 */
const POISON = {
  parentText: 'Mia has a fever of 39 and I am scared, what do I do',
  childName: 'Mia',
  phone: '+16475551234',
  providerMessage: 'provider send failed: HTTP 400, provider code 21610',
  familyId: FAMILY,
};

function serialized(error: AgentError): string {
  return JSON.stringify(buildAgentErrorPayload(error));
}

describe('the payload carries a lane, a class, and a hashed family — nothing else', () => {
  it('reports a deferred coach turn by its reason enum', () => {
    expect(
      buildAgentErrorPayload({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY }),
    ).toEqual({
      event: 'agent_turn_failed',
      distinctId: hashFamilyId(FAMILY),
      properties: {
        lane: 'coach',
        error_class: 'model_unreachable',
        family_hash: hashFamilyId(FAMILY),
      },
    });
  });

  it('reports a provider refusal by its numeric code and whether a retry could help', () => {
    expect(
      buildAgentErrorPayload({
        lane: 'transport',
        code: '21610',
        retry: 'permanent',
        familyId: FAMILY,
      }).properties,
    ).toEqual({
      lane: 'transport',
      error_class: '21610',
      retry: 'permanent',
      family_hash: hashFamilyId(FAMILY),
    });
  });

  it('reports how far past the segment budget an answer ran', () => {
    expect(
      buildAgentErrorPayload({ lane: 'reply_budget', overBy: 47, familyId: FAMILY }).properties,
    ).toEqual({
      lane: 'reply_budget',
      error_class: 'budget_overflow',
      over_by: 47,
      family_hash: hashFamilyId(FAMILY),
    });
  });

  it('keys a pre-auth relay refusal on the lane, since there is no family to blame', () => {
    const payload = buildAgentErrorPayload({ lane: 'relay', reason: 'replayed', familyId: null });
    expect(payload.distinctId).toBe('lane:relay');
    expect(payload.properties).toEqual({ lane: 'relay', error_class: 'replayed' });
    // Absent, not a placeholder: a household that does not exist must not look like one.
    expect(payload.properties).not.toHaveProperty('family_hash');
  });

  it('reports a sweep failure by the kind of promise that was owed', () => {
    expect(
      buildAgentErrorPayload({ lane: 'commitments', kind: 'first_find', familyId: FAMILY })
        .properties.error_class,
    ).toBe('first_find');
  });

  it('reports a claim-reader failure on its own lane and event', () => {
    expect(
      buildAgentErrorPayload({ lane: 'claim_read', reason: 'unreachable', familyId: FAMILY }),
    ).toEqual({
      event: 'agent_claim_read_failed',
      distinctId: hashFamilyId(FAMILY),
      properties: {
        lane: 'claim_read',
        error_class: 'unreachable',
        family_hash: hashFamilyId(FAMILY),
      },
    });
  });
});

describe('the family id never leaves as itself', () => {
  it('sends a one-way digest, not the id', () => {
    const payload = buildAgentErrorPayload({
      lane: 'coach',
      reason: 'model_unreachable',
      familyId: FAMILY,
    });
    expect(JSON.stringify(payload)).not.toContain(FAMILY);
    expect(payload.properties.family_hash).toBe(hashFamilyId(FAMILY));
  });

  it('is stable, so failures for one household group together', () => {
    expect(hashFamilyId(FAMILY)).toBe(hashFamilyId(FAMILY));
    expect(hashFamilyId(FAMILY)).not.toBe(hashFamilyId('f0f1f2f3-1111-4111-8111-aaaaaaaaaaab'));
  });
});

describe('no free text can reach the payload (poisoned fixtures)', () => {
  // POSITIVE CONTROL — without this, every assertion below could pass because the
  // payload was empty, or because the fixture never reached the builder at all. This
  // proves the same channel DOES carry the value it is supposed to.
  it('positive control: an enum class the same width as a name does come through', () => {
    expect(serialized({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY })).toContain(
      'model_unreachable',
    );
  });

  it("a parent's own text passed as a reason is dropped, not sent", () => {
    const out = serialized({ lane: 'coach', reason: POISON.parentText, familyId: FAMILY });
    expect(out).not.toContain('fever');
    expect(out).not.toContain(POISON.parentText);
    expect(out).toContain('unclassified');
  });

  it('a claim-read failure drops a body passed as the reason', () => {
    const out = serialized({ lane: 'claim_read', reason: POISON.parentText, familyId: FAMILY });
    expect(out).not.toContain('fever');
    expect(out).toContain('unclassified');
    expect(out).toContain('agent_claim_read_failed');
  });

  it("a child's name passed as a commitment kind is dropped", () => {
    // Lowercase and short — it would pass a naive length check. The token rule is what
    // catches it: a capitalised or spaced value is not an enum from this repo.
    const out = serialized({ lane: 'commitments', kind: POISON.childName, familyId: FAMILY });
    expect(out).not.toContain('Mia');
    expect(out).toContain('unclassified');
  });

  it("the provider's own error string is dropped where only its code belongs", () => {
    const out = serialized({
      lane: 'transport',
      code: POISON.providerMessage,
      retry: 'permanent',
      familyId: FAMILY,
    });
    expect(out).not.toContain('provider send failed');
    expect(out).toContain('unclassified');
  });

  it('a phone number passed as a relay reason is dropped', () => {
    const out = serialized({ lane: 'relay', reason: POISON.phone, familyId: null });
    expect(out).not.toContain('6475551234');
    expect(out).toContain('unclassified');
  });

  it('a trim overflow reports a count and cannot report a body', () => {
    // `overBy` is a number: the type system is the guarantee here, and this pins that
    // the sent payload is the count and the two enums, with no room beside them.
    const payload = buildAgentErrorPayload({
      lane: 'reply_budget',
      overBy: POISON.parentText.length,
      familyId: FAMILY,
    });
    expect(Object.keys(payload.properties).sort()).toEqual([
      'error_class',
      'family_hash',
      'lane',
      'over_by',
    ]);
  });
});

describe('reporting never makes a failure worse', () => {
  beforeEach(() => {
    resetAnalyticsAbsenceLogForTests();
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', 'https://ph.example.com');
    vi.stubEnv('POSTHOG_HOST', '');
    // Error tracking stays dark here; this block is about the product event.
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', '');
    resetPosthogClientsForTests();
  });
  afterEach(async () => {
    await flushPosthog();
    resetAgentErrorDedupeForTests();
    resetPosthogClientsForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetCanaryFamilyCacheForTests();
  });

  it('swallows a provider outage and says so, rather than throwing into a catch block', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNRESET');
      }),
    );

    await expect(
      captureAgentError({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY }),
    ).resolves.toBe('provider_error');
  });

  it('names the missing key instead of pretending the report was sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      captureAgentError({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY }),
    ).resolves.toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not look up the canary when neither capture will send', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    vi.stubEnv('POSTHOG_ERROR_TRACKING_ENABLED', '');
    const lookup = vi.fn(async () => true);
    setCanaryFamilyLookupForTests(lookup);

    await expect(
      captureAgentError({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY }),
    ).resolves.toBe('not_configured');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('looks up the canary when only exception tracking will send', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', 'phc_project');
    vi.stubEnv('POSTHOG_ERROR_TRACKING_ENABLED', 'true');
    vi.stubEnv('POSTHOG_HOST', 'https://ph.example.com');
    resetPosthogClientsForTests();
    const lookup = vi.fn(async () => true);
    setCanaryFamilyLookupForTests(lookup);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 })),
    );

    await expect(
      captureAgentError({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY }),
    ).resolves.toBe('not_configured');
    expect(lookup).toHaveBeenCalledWith(FAMILY);
  });

  it('looks up the canary when a product capture will send', async () => {
    const lookup = vi.fn(async () => true);
    setCanaryFamilyLookupForTests(lookup);
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureAgentError({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY });

    expect(lookup).toHaveBeenCalledWith(FAMILY);
    const { events } = decodeBatch(fetchMock.mock.calls[0]?.[1]);
    expect(events[0]?.properties.canary).toBe(true);
  });

  it('keeps a canary failure out of error tracking and emits canary_health', async () => {
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', 'phc_project');
    vi.stubEnv('POSTHOG_ERROR_TRACKING_ENABLED', 'true');
    vi.stubEnv('POSTHOG_HOST', 'https://ph.example.com');
    resetPosthogClientsForTests();
    setCanaryFamilyLookupForTests(async () => true);
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureAgentError({
      lane: 'claim_read',
      reason: 'unreachable',
      familyId: FAMILY,
    });

    const decoded = fetchMock.mock.calls.map((call) => decodeBatch(call[1]));
    const events = decoded.flatMap((batch) => batch.events);
    expect(events.some((event) => event.event === '$exception')).toBe(false);
    expect(events.some((event) => event.event === 'canary_health')).toBe(true);
    const health = events.find((event) => event.event === 'canary_health');
    expect(health?.properties).toMatchObject({
      canary: true,
      lane: 'claim_read',
      reason: 'unreachable',
    });
    const text = decoded.map((batch) => batch.text).join('\n');
    expect(text).not.toContain(FAMILY);
  });

  it('does not file a retried coach deferral as an exception', async () => {
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', 'phc_project');
    vi.stubEnv('POSTHOG_ERROR_TRACKING_ENABLED', 'true');
    vi.stubEnv('POSTHOG_HOST', 'https://ph.example.com');
    resetPosthogClientsForTests();
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureAgentError({
      lane: 'coach',
      reason: 'claim_read_failed',
      familyId: FAMILY,
    });

    const events = fetchMock.mock.calls.flatMap((call) => decodeBatch(call[1]).events);
    expect(events.some((event) => event.event === '$exception')).toBe(false);
    expect(events.some((event) => event.event === 'agent_turn_failed')).toBe(true);
  });

  it('sends the poisoned-fixture-proof payload on the wire, not just in the builder', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await captureAgentError({ lane: 'coach', reason: POISON.parentText, familyId: FAMILY });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { text, events } = decodeBatch(fetchMock.mock.calls[0]?.[1]);
    expect(text).not.toContain('fever');
    expect(text).not.toContain(FAMILY);
    expect(ours(events[0]?.properties ?? {})).toEqual({
      lane: 'coach',
      error_class: 'unclassified',
      family_hash: hashFamilyId(FAMILY),
    });
  });
});

const INCIDENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('the exception name carries the cause', () => {
  it('names a coach timeout AgentError_coach_turn_timeout', () => {
    const identity = agentExceptionIdentity({
      lane: 'coach',
      reason: 'turn_timeout',
      familyId: FAMILY,
    });
    expect(identity.name).toBe('AgentError_coach_turn_timeout');
    expect(identity.fingerprint).toBe('AgentError_coach_turn_timeout');
    expect(identity.value).toBe('coach/turn_timeout');
    expect(identity.context).toMatchObject({
      lane: 'coach',
      reason: 'turn_timeout',
      code: 'turn_timeout',
      parents: 'hit',
      family_hash: hashFamilyId(FAMILY),
    });
    expect(JSON.stringify(identity)).not.toContain(FAMILY);
  });

  it('classifies a grammar 400 and a duplicate key without copying the message', () => {
    const grammar = thrownCause(
      Object.assign(
        new Error(`compiled grammar is too large. ${POISON.parentText} ${POISON.phone}`),
        {
          status: 400,
        },
      ),
    );
    expect(grammar).toEqual({ reason: 'anthropic_400_grammar', httpStatus: 400 });
    expect(JSON.stringify(grammar)).not.toContain('fever');
    expect(JSON.stringify(grammar)).not.toContain('6475551234');

    const duplicate = thrownCause(
      Object.assign(new Error(`duplicate key value violates unique constraint ${POISON.phone}`), {
        name: 'PostgresError',
        code: '23505',
      }),
    );
    expect(duplicate).toEqual({ reason: 'pg_23505', pgCode: '23505' });
    expect(JSON.stringify(duplicate)).not.toContain(POISON.phone);

    const timeout = new Error('the pool waited');
    timeout.name = 'QueryTimeoutError';
    expect(thrownCause(timeout)).toEqual({ reason: 'query_timeout' });

    const wrapped = new Error('handler failed');
    wrapped.cause = Object.assign(new Error('duplicate'), { code: '23505' });
    expect(thrownCause(wrapped).pgCode).toBe('23505');
  });

  it('drops a free-text reason from the exception name', () => {
    const identity = agentExceptionIdentity({
      lane: 'coach',
      reason: POISON.parentText,
      familyId: FAMILY,
    });
    expect(identity.name).toBe('AgentError_coach_unclassified');
    expect(identity.value).toBe('coach/unclassified');
    expect(JSON.stringify(identity)).not.toContain('fever');
    expect(JSON.stringify(identity)).not.toContain('Mia');
  });
});

describe('one failure is one exception, and a parent-facing one pages once', () => {
  beforeEach(() => {
    resetAnalyticsAbsenceLogForTests();
    resetAgentErrorDedupeForTests();
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');
    vi.stubEnv('POSTHOG_PROJECT_API_KEY', 'phc_project');
    vi.stubEnv('POSTHOG_ERROR_TRACKING_ENABLED', 'true');
    vi.stubEnv('POSTHOG_HOST', 'https://ph.example.com');
    resetPosthogClientsForTests();
  });

  afterEach(async () => {
    await flushPosthog();
    resetPosthogClientsForTests();
    resetAgentErrorDedupeForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends the cause on the wire and nothing from the message', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const cause = thrownCause(
      Object.assign(new Error(`compiled grammar is too large ${POISON.parentText}`), {
        status: 400,
      }),
    );

    await captureAgentError({
      lane: 'coach',
      reason: cause.reason,
      familyId: FAMILY,
      ...(cause.httpStatus !== undefined ? { httpStatus: cause.httpStatus } : {}),
      incidentId: INCIDENT,
    });

    const decoded = fetchMock.mock.calls.map((call) => decodeBatch(call[1]));
    const exceptions = decoded
      .flatMap((batch) => batch.events)
      .filter((event) => event.event === '$exception');
    expect(exceptions).toHaveLength(1);
    const properties = exceptions[0]?.properties ?? {};
    const list = properties.$exception_list as { type: string; value: string }[];
    expect(list[0]?.type).toBe('AgentError_coach_anthropic_400_grammar');
    expect(list[0]?.value).toBe('coach/anthropic_400_grammar');
    expect(properties.$exception_fingerprint).toBe('AgentError_coach_anthropic_400_grammar');
    expect(properties).toMatchObject({
      lane: 'coach',
      reason: 'anthropic_400_grammar',
      http_status: '400',
      parents: 'hit',
      family_hash: hashFamilyId(FAMILY),
    });
    const text = decoded.map((batch) => batch.text).join('\n');
    expect(text).not.toContain('fever');
    expect(text).not.toContain(FAMILY);
    expect(text).not.toContain(POISON.phone);
  });

  it('collapses a retry of the same incident to one exception', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const error: AgentError = {
      lane: 'drain',
      reason: 'pg_23505',
      familyId: FAMILY,
      pgCode: '23505',
      incidentId: 'job-23505',
      stage: 'channel.send',
    };

    await captureAgentError(error);
    await captureAgentError(error);

    const exceptions = fetchMock.mock.calls
      .flatMap((call) => decodeBatch(call[1]).events)
      .filter((event) => event.event === '$exception');
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]?.properties.pg_code).toBe('23505');
    expect(exceptions[0]?.properties.$exception_fingerprint).toBe('AgentError_drain_pg_23505');
  });

  it('pages an apology once per incident and does not page a retry or a deferral', async () => {
    const pages: unknown[] = [];
    setAgentErrorPagerForTests(async (page) => {
      pages.push(page);
      return 'paged';
    });
    const apology: AgentError = {
      lane: 'coach',
      reason: 'apology_sent',
      familyId: FAMILY,
      incidentId: INCIDENT,
    };

    await captureAgentError(apology);
    await captureAgentError(apology);
    await captureAgentError({ lane: 'coach', reason: 'model_unreachable', familyId: FAMILY });
    await captureAgentError({ ...apology, incidentId: undefined, paged: true });

    expect(pages).toEqual([
      parentFacingOpsPage({
        lane: 'coach',
        reason: 'apology_sent',
        familyId: FAMILY,
        incidentId: INCIDENT,
      }),
    ]);
    expect(pages[0]).toMatchObject({
      site: 'agent_no_answer',
      facts: { lane: 'coach', reason: 'apology_sent' },
      ref: INCIDENT,
    });
  });
});
