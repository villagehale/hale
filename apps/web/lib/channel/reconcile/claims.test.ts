import { describe, expect, it } from 'vitest';
import { claimsForTestSegments } from '~/lib/testing/claim-kind-reader.fixture';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';
import { neverBackableFromRead, readOutboundClaimKinds } from './claim-kind';
import { claimsNoLedgerCanBack, stateClaimsFromRead } from './claims';
import { segmentSentences } from './sentences';

/**
 * VIL-977 · the model names the claim kind. These tests stub the reader and feed it
 * the real claim shapes; they do not classify the sentence in code.
 */

const NOW = new Date('2026-11-03T12:00:00Z');

async function kindsOf(body: string, reader = scriptedClaimReader(claimsForTestSegments)) {
  const read = await readOutboundClaimKinds({
    body,
    language: 'en',
    timeZone: 'America/Toronto',
    now: NOW,
    reader,
  });
  expect(read.status).toBe('read');
  return read.status === 'read' ? read.claims : [];
}

describe('claim kinds from a stubbed model read', () => {
  it('reads a future promise "I\'ll text you back" as the kind the reader named', async () => {
    const claims = await kindsOf("I'll text you back with what I find.");
    expect(claims.map((claim) => claim.kind)).toEqual(['activity_followup']);
    expect(claims[0]?.sentence).toBe("I'll text you back with what I find.");
  });

  it('reads a progressive "I\'m looking" as the kind the reader named', async () => {
    const claims = await kindsOf("I'm looking for toddler swim nearby.");
    expect(claims.map((claim) => claim.kind)).toEqual(['activity_followup']);
  });

  it('reads a cease "I\'ll stop" as self_referential', async () => {
    const claims = await kindsOf("I'll stop sending the one-sec messages.");
    expect(claims.map((claim) => claim.kind)).toEqual(['self_referential']);
    expect(claimsNoLedgerCanBack(claims).map((claim) => claim.kind)).toEqual(['self_referential']);
  });

  it('reads an own-output promise as self_referential', async () => {
    const claims = await kindsOf("I'll cut the one sec messages and just answer.");
    expect(claims.map((claim) => claim.kind)).toEqual(['self_referential']);
  });

  it('carries the reader segment as the span a lane can drop', async () => {
    const body = "Swim runs Tuesdays at 4. I'll cut the one sec messages and just answer.";
    const claims = await kindsOf(body);
    expect(claims).toEqual([
      expect.objectContaining({
        sentence: "I'll cut the one sec messages and just answer.",
        kind: 'self_referential',
      }),
    ]);
  });

  it('maps several reader claims in order', async () => {
    const claims = await kindsOf(
      "I'm watching that morning and I'll text you before it goes live. Your well-baby visit is booked.",
    );
    expect(claims.map((claim) => claim.kind)).toEqual(['registration_watch', 'scheduled_event']);
  });

  it('treats a co-parent invite as a promise no ledger can back', async () => {
    const live = "I'll send them an invite.";
    const claims = await kindsOf(live);
    expect(claims.map((claim) => claim.kind)).toEqual(['co_parent_invite']);
    const earlier = "Got it, I'll send an invite to that number so they can join this thread.";
    const read = await readOutboundClaimKinds({
      body: earlier,
      now: NOW,
      reader: scriptedClaimReader(claimsForTestSegments),
    });
    expect(neverBackableFromRead(read).map((claim) => claim.kind)).toEqual(['co_parent_invite']);
  });

  it('invents no claim when the model read fails, and does not throw', async () => {
    const read = await readOutboundClaimKinds({
      body: "I'll stop sending the one-sec messages.",
      now: NOW,
      reader: scriptedClaimReader(() => 'unreachable'),
    });
    expect(read).toEqual({ status: 'failed', reason: 'unreachable' });
    expect(neverBackableFromRead(read)).toEqual([]);
  });

  it('maps a successful read without reading the sentence', () => {
    const body = "I'll text you back tomorrow.";
    const segments = segmentSentences(body, 'en');
    expect(
      stateClaimsFromRead({
        segments,
        claims: [{ segment: 0, kind: 'activity_followup', row: 'none' }],
      }),
    ).toEqual([expect.objectContaining({ sentence: body, kind: 'activity_followup', words: [] })]);
  });
});
