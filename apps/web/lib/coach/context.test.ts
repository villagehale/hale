import { describe, expect, it } from 'vitest';
import { _internal } from './context';

/**
 * Per-child focus reaching the agent context. The parent picks a child via the
 * chip; that child's slice must ground the agent on the right stage — and a teen's
 * slice must be redacted to stage only (rule #1: no name, no age, no companion
 * detail). A focus id naming no child of the family resolves to null (no
 * cross-family leak), falling back to the family scope.
 */

const NOW = new Date('2026-06-17T00:00:00Z');

const ROWS = [
  { id: 'tot', name: 'Mara', dateOfBirth: '2024-05-01' }, // ~25mo → toddler
  { id: 'teen', name: 'Eli', dateOfBirth: '2010-01-01' }, // 16y → teenager
];

describe('toFocusedChild', () => {
  it('surfaces a non-teen child with name, age, stage, and the companion view', () => {
    const focused = _internal.toFocusedChild('tot', ROWS, 'Canada', NOW);
    expect(focused).not.toBeNull();
    expect(focused?.id).toBe('tot');
    expect(focused?.stage).toBe('toddler');
    expect(focused?.name).toBe('Mara');
    expect(focused?.teenRedacted).toBe(false);
    // The deterministic companion view grounds the agent on the toddler stage.
    expect(focused?.companion?.stage).toBe('toddler');
    expect(focused?.ageMonths).toBe(25);
  });

  it('redacts a teenager to stage only — no name, age, or companion detail (rule #1)', () => {
    const focused = _internal.toFocusedChild('teen', ROWS, 'Canada', NOW);
    expect(focused?.stage).toBe('teenager');
    expect(focused?.teenRedacted).toBe(true);
    expect(focused?.name).toBeNull();
    expect(focused?.ageMonths).toBeNull();
    expect(focused?.companion).toBeNull();
  });

  it("reads the schedule for the family row's country: Canada's for Canada only (D6)", () => {
    const canadian = _internal.toFocusedChild('tot', ROWS, 'Canada', NOW);
    expect(canadian?.companion?.healthSchedule).toBe('canada');
    expect(canadian?.companion?.nextHealth.length).toBeGreaterThan(0);
    const american = _internal.toFocusedChild('tot', ROWS, 'United States', NOW);
    expect(american?.companion?.healthSchedule).toBe('no_verified_us_schedule');
    expect(american?.companion?.nextHealth).toEqual([]);
    expect(_internal.toFocusedChild('tot', ROWS, null, NOW)?.companion?.nextHealth).toEqual([]);
  });

  it('resolves an unknown / cross-family focus id to null (no leak)', () => {
    expect(_internal.toFocusedChild('not-ours', ROWS, 'Canada', NOW)).toBeNull();
  });
});

/**
 * The transcript the agent reasons over is bounded (MEM-4).
 *
 * One conversation of record per family is the right architecture, but it made
 * the transcript grow without limit — a product built for ages 0–18 was loading
 * the family's entire history into every turn, so the coach got slower and
 * dumber the longer a family stayed. Newest-N verbatim plus one compacted digest
 * bounds it; the digest NAMES what it dropped rather than silently shrinking the
 * thread (the same discipline as the agent loop's tool-result truncation notice).
 */
describe('compactTranscript (MEM-4)', () => {
  const turn = (role: 'user' | 'assistant', content: string) => ({ role, content });

  function thread(
    pairs: number,
    prefix = 'turn',
  ): Array<{ role: 'user' | 'assistant'; content: string }> {
    const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (let i = 0; i < pairs; i += 1) {
      out.push(turn('user', `${prefix} question ${i}`));
      out.push(turn('assistant', `${prefix} answer ${i}`));
    }
    return out;
  }

  it('passes a short thread through untouched, with no digest', () => {
    const short = thread(3);
    const out = _internal.compactTranscript(short);
    expect(out.transcript).toEqual(short);
    expect(out.transcriptSummary).toBeNull();
  });

  it('keeps exactly the newest N turns verbatim once the budget is exceeded', () => {
    const long = thread(40); // 80 turns
    const out = _internal.compactTranscript(long);

    expect(out.transcript).toHaveLength(_internal.TRANSCRIPT_VERBATIM_TURNS);
    // The tail that survives is the NEWEST tail, in order — the last turn of the
    // input must still be the last turn the model sees.
    expect(out.transcript).toEqual(long.slice(long.length - _internal.TRANSCRIPT_VERBATIM_TURNS));
    expect(out.transcript[out.transcript.length - 1]).toEqual(turn('assistant', 'turn answer 39'));
  });

  it('does not file a mailbox snippet as Hale or the parent', () => {
    const snippet = 'POOL-SNIPPET-XYZ';
    const long = [...thread(4), { role: 'tool' as const, content: snippet }, ...thread(6)];
    const summary = _internal.compactTranscript(long).transcriptSummary ?? '';
    expect(summary).toContain(`External: "${snippet}"`);
    expect(summary).not.toContain(`Hale: "${snippet}"`);
    expect(summary).not.toContain(`Parent: "${snippet}"`);
  });

  it("names how many turns were dropped and carries the parent's earlier asks", () => {
    const long = [...thread(4), turn('user', 'we switched Ella to the 2pm nap'), ...thread(6)];
    const out = _internal.compactTranscript(long);
    const summary = out.transcriptSummary;
    if (!summary) throw new Error('expected a digest for an over-budget thread');

    // The count is the real number of dropped turns, not a vague "some".
    expect(summary).toContain(String(long.length - _internal.TRANSCRIPT_VERBATIM_TURNS));
    // The parent's own earlier words survive — that is the continuity the digest buys.
    expect(summary).toContain('we switched Ella to the 2pm nap');
    // ...and the model is told this is partial, so it asks instead of asserting.
    expect(summary).toMatch(/partial/i);
  });

  it("carries Hale's own earlier replies into the digest, not only the parent's asks", () => {
    // The 2026-08-20 amnesia shape, minimised: Hale states a time, the thread runs on
    // past the verbatim window, and the parent asks it to repeat itself. The digest
    // used to keep the parent's side ONLY, so the answer was unrecoverable by
    // construction — 52 of the founder thread's 63 assistant turns left no trace.
    const long = [
      ...thread(4),
      turn('assistant', 'Remy swims Thursday at 4:30 at the Rec Centre.'),
      ...thread(6),
    ];
    const summary = _internal.compactTranscript(long).transcriptSummary;
    if (!summary) throw new Error('expected a digest for an over-budget thread');

    expect(summary).toContain('Remy swims Thursday at 4:30');
  });

  it('says who spoke each excerpt, so an answer is never read back as an ask', () => {
    const long = [
      ...thread(4),
      turn('user', 'when is swimming'),
      turn('assistant', 'Thursday at 4:30.'),
      ...thread(6),
    ];
    const summary = _internal.compactTranscript(long).transcriptSummary;
    if (!summary) throw new Error('expected a digest for an over-budget thread');

    // Attribution, not just presence: an unlabelled excerpt list turns Hale's own
    // answer into something the parent claimed, which is worse than dropping it.
    expect(summary).toMatch(/parent:\s*"when is swimming"/i);
    expect(summary).toMatch(/hale:\s*"Thursday at 4:30\."/i);
    // And the old lie is gone — it was true only while the digest was one-sided.
    expect(summary).not.toMatch(/Hale's own earlier replies are not included/i);
  });

  it('keeps the last ten turns verbatim and digests the rest', () => {
    expect(_internal.TRANSCRIPT_VERBATIM_TURNS).toBe(10);
  });

  it('a long thread costs fewer input tokens at ten turns plus a summary than at forty', () => {
    const bulky = Array.from({ length: 80 }, (_, i) =>
      turn(i % 2 === 0 ? 'user' : 'assistant', `turn ${i} ${'word '.repeat(40)}`),
    );
    const beforeChars = bulky.slice(-40).reduce((sum, message) => sum + message.content.length, 0);
    const out = _internal.compactTranscript(bulky);
    const afterChars =
      out.transcript.reduce((sum, message) => sum + message.content.length, 0) +
      (out.transcriptSummary?.length ?? 0);
    const beforeTokens = Math.ceil(beforeChars / 4);
    const afterTokens = Math.ceil(afterChars / 4);
    expect(out.transcript).toHaveLength(10);
    expect(out.transcriptSummary).toMatch(/earlier turns/);
    expect(afterTokens).toBeLessThan(beforeTokens);
  });

  it('bounds the digest itself — it does not grow with the thread', () => {
    const chatty = (pairs: number) =>
      _internal.compactTranscript(
        Array.from({ length: pairs * 2 }, (_, i) =>
          turn(i % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(400)),
        ),
      ).transcriptSummary ?? '';

    const hundred = chatty(100);
    const fiveThousand = chatty(5_000);

    // A digest that scales with history just relocates the unbounded transcript.
    // 50x the history may only move the length by the digits of the dropped-turn
    // count; anything per-turn would be orders of magnitude, not a rounding error.
    expect(fiveThousand.length - hundred.length).toBeLessThan(10);
    // ~4 chars/token: the whole compacted block stays well inside one turn's budget.
    expect(fiveThousand.length / 4).toBeLessThanOrEqual(512);
    // And when the digest's own budget bites, that is said too — never silent.
    expect(fiveThousand).toMatch(/omitted/i);
  });

  it('holds the whole thread slice bounded regardless of family age', () => {
    const decade = _internal.compactTranscript(thread(5_000));
    const oneYear = _internal.compactTranscript(thread(500));

    // The slice the model sees is a constant number of turns whatever the family's
    // age — this is the whole point: loyalty must not buy a slower, dumber coach.
    expect(decade.transcript).toHaveLength(_internal.TRANSCRIPT_VERBATIM_TURNS);
    expect(oneYear.transcript).toHaveLength(_internal.TRANSCRIPT_VERBATIM_TURNS);
    // 10x the history, same bounded payload. The slack is 100 rather than 10 because
    // the digest now labels each excerpt with its speaker: how many labelled excerpts
    // fit under a CHARACTER budget depends on how long they are, and this fixture's
    // own turn numbers get a digit wider at 10x. The invariant is the ceiling, which
    // is asserted absolutely below — never a payload that scales with the thread.
    const grew = JSON.stringify(decade).length - JSON.stringify(oneYear).length;
    expect(grew).toBeLessThan(100);
    expect(decade.transcriptSummary?.length ?? 0).toBeLessThan(2_048);
  });
});
