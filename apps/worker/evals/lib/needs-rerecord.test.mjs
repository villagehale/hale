import { describe, expect, it } from 'vitest';
import { rerecordGate } from './needs-rerecord.mjs';

describe('rerecord gate', () => {
  const knownIds = ['a', 'b'];

  it('passes when every listed case missed and none hit', () => {
    const gate = rerecordGate({
      pending: ['a'],
      stale: [],
      listed: ['a'],
      knownIds,
    });
    expect(gate.ok).toBe(true);
    expect(gate.lines.join('\n')).toMatch(/needs live re-record/);
  });

  it('fails when a listed case is still cached', () => {
    const gate = rerecordGate({
      pending: [],
      stale: ['a'],
      listed: ['a'],
      knownIds,
    });
    expect(gate.ok).toBe(false);
    expect(gate.lines.join('\n')).toMatch(/remove from the re-record list/);
  });

  it('fails on a miss that was not listed', () => {
    const gate = rerecordGate({
      pending: [],
      stale: [],
      unexpected: ['b'],
      listed: ['a'],
      knownIds,
    });
    expect(gate.ok).toBe(false);
  });

  it('fails when the list names a fixture that does not exist', () => {
    const gate = rerecordGate({
      pending: [],
      stale: [],
      listed: ['gone'],
      knownIds,
    });
    expect(gate.ok).toBe(false);
    expect(gate.unknown).toEqual(['gone']);
  });
});
