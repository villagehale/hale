import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type CountedInbound,
  IGNORE_REASONS,
  type IgnoredInbound,
  NAMED_DROPS,
  countedInbound,
  dropReason,
  ignoredFor,
} from './inbound-outcome';
import type { InboundRouteOutcome } from './inbound-route';

/** VIL-777 · a dropped inbound always says why, held by the type and by the source. */

const ROOT = resolve(import.meta.dirname, '../..');
const DOOR_FILES = [
  'lib/channel/intake/machine.ts',
  'lib/channel/inbound-route.ts',
  'lib/channel/linq/inbound.ts',
] as const;
const source = (file: string) => readFileSync(resolve(ROOT, file), 'utf8');

/** Every bare way to say "ignored" with no reason beside it. */
function bareIgnores(text: string): string[] {
  return [
    ...text.matchAll(/countOutcome\(\s*'ignored'\s*\)/g),
    ...text.matchAll(/return 'ignored';/g),
    ...text.matchAll(/outcome = 'ignored'/g),
    ...text.matchAll(/(?<!IntakeOutcome, )\{\s*status: 'ignored'\s*\}/g),
    ...text.matchAll(/\{\s*status: 'ignored',\s*reason: (?:''|null|undefined)/g),
    ...text.matchAll(/count: 'ignored'/g),
  ].map((match) => match[0]);
}

describe('an ignored inbound carries a reason', () => {
  it('cannot be typed without one', () => {
    // @ts-expect-error a bare ignored is not an outcome
    const bare: InboundRouteOutcome = 'ignored';
    // @ts-expect-error nor is an ignored with an empty reason
    const empty: IgnoredInbound = { outcome: 'ignored', reason: '' };
    // @ts-expect-error nor with a null one
    const none: IgnoredInbound = { outcome: 'ignored', reason: null };
    // @ts-expect-error and it cannot be counted without one
    const counted: CountedInbound = ['ignored'];
    // @ts-expect-error not through the counter's own helper either
    const swapped = () => countedInbound('ignored');
    // @ts-expect-error nor as a group turn's count, which may be ignored
    const turn = (count: 'ignored' | 'intake') => countedInbound(count);
    expect([bare, empty, none, counted, swapped, turn]).toHaveLength(6);
    expect(countedInbound(ignoredFor('opted_out'))).toEqual(['ignored', 'opted_out']);
  });

  it.each(DOOR_FILES)('has no bare ignored in %s', (file) => {
    expect(bareIgnores(source(file))).toEqual([]);
  });

  it('would see one, and reads files that really do ignore', () => {
    expect(
      bareIgnores(
        "await deps.countOutcome('ignored'); return 'ignored'; x({ status: 'ignored' }); y({ status: 'ignored', reason: '' })",
      ),
    ).toHaveLength(4);
    expect(source(DOOR_FILES[0]).match(/status: 'ignored', reason: /g)?.length).toBeGreaterThan(8);
    expect(source(DOOR_FILES[2]).match(/countOutcome\('ignored', /g)?.length).toBeGreaterThan(15);
  });

  it('keeps every reason a short enum token, each once', () => {
    expect(new Set(IGNORE_REASONS).size).toBe(IGNORE_REASONS.length);
    for (const reason of IGNORE_REASONS) expect(reason).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
  });

  it('gives a named drop its own name as the reason, and an answered text none', () => {
    for (const name of NAMED_DROPS) expect(dropReason(name)).toBe(name);
    expect(dropReason('intake')).toBeNull();
    expect(dropReason('handed_off')).toBeNull();
  });
});
