import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Barton's rule: no regex or word-list intent detection. An English word-list
 * regex is an alternation of plain words inside word boundaries, the shape of
 * `/\b(yes|no|stop)\b/i`, in a regex literal or a RegExp string. This file
 * counts them across apps and packages source, tests excluded. The allowlist
 * is today's files and counts. It may only shrink. Raising an allowlist needs
 * Barton's own words.
 */
const ALLOWED: Readonly<Record<string, number>> = {
  'apps/web/lib/channel/consent-ask.ts': 1,
  'apps/web/lib/channel/coparent/duty/cadence.ts': 1,
  'apps/web/lib/channel/coparent/duty/extract.ts': 1,
  'apps/web/lib/channel/coparent/duty/parse.ts': 2,
  'apps/web/lib/channel/intake/cold-start/ladder.ts': 1,
  'apps/web/lib/channel/intake/friend-voice.ts': 6,
  // Sloane approved the send gate's signup-progress phrase check as an exception (VIL-961).
  'apps/web/lib/channel/parent-text-send-gate.ts': 2,
  'apps/web/lib/channel/rec-morning/match.ts': 1,
  'apps/web/lib/channel/reconcile/claims.ts': 2,
  'apps/web/lib/channel/referral/share.ts': 1,
  'apps/web/lib/channel/stated-state.ts': 4,
  'apps/web/lib/coach/action-intent.ts': 1,
  'apps/web/lib/coach/topic.ts': 1,
  'apps/web/lib/party/reply.ts': 1,
  'apps/web/lib/passport/signals.ts': 3,
  'apps/web/lib/signup/plan/reader.ts': 1,
  'apps/web/lib/testing/onboarding-live-rules.ts': 1,
  'apps/web/lib/village/intros/voice.ts': 1,
  'apps/worker/evals/borrowed-find-dates.mjs': 2,
  'apps/worker/evals/calendar-cancel-voice-fixtures.mjs': 1,
  'apps/worker/evals/calendar-kid-notice-fixtures.mjs': 1,
  'apps/worker/evals/coach-channel-menu-gate.mjs': 1,
  'apps/worker/evals/followup-voice-fixtures.mjs': 2,
  'apps/worker/evals/identity-ask-fixtures.mjs': 1,
  'apps/worker/evals/run-coach-channel-eval.mjs': 1,
  'apps/worker/evals/run-coach-plan-eval.mjs': 1,
  'apps/worker/evals/run-intro-voice-eval.mjs': 1,
};

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', 'coverage', 'build']);
const SOURCE = /\.(ts|tsx|mjs|js)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** `\b(yes|no|stop)\b` in a regex literal, or the same bytes escaped in a string. */
const WORD_LIST = /\\{1,2}b\((?:\?:)?[A-Za-z]{2,}(?:\|[A-Za-z]{2,})+\)\\{1,2}b/g;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => ' '.repeat(block.length))
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

function countWordLists(source: string): number {
  return [...stripComments(source).matchAll(WORD_LIST)].length;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!SOURCE.test(name) || TEST_FILE.test(name) || name.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}

function wordListCounts(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const root of ['apps', 'packages']) {
    for (const file of sourceFiles(join(REPO_ROOT, root))) {
      const count = countWordLists(readFileSync(file, 'utf8'));
      if (count > 0) found[relative(REPO_ROOT, file)] = count;
    }
  }
  return found;
}

describe('English word-list regexes', () => {
  it('do not grow past today', () => {
    expect(wordListCounts()).toEqual(ALLOWED);
  });

  it('positive control: the scan sees a word-list regex and ignores a plain alternation', () => {
    expect(countWordLists('const STOP = /\\b(yes|no|stop)\\b/i;')).toBe(1);
    expect(countWordLists('new RegExp("\\\\b(?:yes|no)\\\\b", "i")')).toBe(1);
    expect(countWordLists('const n = /(yes|no)/;')).toBe(0);
    expect(countWordLists('const n = /\\b(a|b)\\b/;')).toBe(0);
    expect(countWordLists('const n = /\\b(https?:\\/\\/|www)\\b/;')).toBe(0);
  });
});

/**
 * The shapes #1675 used to decide a name, an unborn baby, or a re-ask from the
 * parent's words or an old outbound. They are not the `\b(yes|no)\b` form, so
 * the allowlist above does not see them. They stay at zero.
 */
const INTENT_SHAPE =
  /expectingFromWords|NOT_A_CHILD_NAME|EXPLICIT_CHILD_NAME|gaveNumericAge|NAME_REJECTION|function askedAge|function askedPlace|okay\|hi\|hey|reads those words/g;

function intentShapes(source: string): string[] {
  return [...stripComments(source).matchAll(INTENT_SHAPE)].map((hit) => hit[0]);
}

describe('intent word lists from parent words', () => {
  it('are not in production source', () => {
    const found: Record<string, string[]> = {};
    for (const root of ['apps', 'packages']) {
      for (const file of sourceFiles(join(REPO_ROOT, root))) {
        const hits = intentShapes(readFileSync(file, 'utf8'));
        if (hits.length > 0) found[relative(REPO_ROOT, file)] = hits;
      }
    }
    expect(found).toEqual({});
  });

  it('positive control: the scan sees the name list, the age ask, and the flipped note', () => {
    expect(intentShapes('const NOT_A_CHILD_NAME = /^(?:yes|no|okay|hi|hey)$/i;')).toEqual([
      'NOT_A_CHILD_NAME',
      'okay|hi|hey',
    ]);
    expect(intentShapes('function askedAge(body: string) { return /\\bhow old\\b/; }')).toEqual([
      'function askedAge',
    ]);
    expect(intentShapes('function askedPlace(body: string) {}')).toEqual(['function askedPlace']);
    expect(intentShapes('parent-answer.ts reads those words')).toEqual(['reads those words']);
    expect(intentShapes('const n = /(yes|no)/;')).toEqual([]);
  });

  it("keeps the note that code does not read the parent's words", () => {
    const note = readFileSync(
      join(REPO_ROOT, 'apps/web/lib/channel/intake/onboarding-turn.ts'),
      'utf8',
    );
    expect(note).toContain("It does not read the parent's words to");
    expect(intentShapes(note)).toEqual([]);
  });
});

/**
 * A keyword list written without a regex: a loop that compares one value to
 * plain words, or the same value compared to those words one by one. The
 * regex allowlist above does not cover these. The scan is limited to intake
 * reply-checking (`friend-voice.ts`). Hits already on main there are the
 * baseline. A new list still fails. Raising that baseline to hide a new list
 * is the same as raising the regex allowlist.
 */
const INTAKE_REPLY_CHECK = 'apps/web/lib/channel/intake/friend-voice.ts';
/** Date-part types `instantFactSlots` already compared on main. */
const INTAKE_REPLY_BASELINE: Readonly<Record<string, readonly string[]>> = {
  [INTAKE_REPLY_CHECK]: [
    'loop type: day|hour|minute|month|weekday',
    'loop type: day|hour|minute|month|weekday',
    'loop type: day|hour|minute|month|weekday',
    'loop type: day|month|weekday',
    'loop type: day|month|weekday',
  ],
};
const WORD_COMPARE =
  /\b([A-Za-z_][\w]*)\s*(?:===|!==)\s*['"][A-Za-z]{2,}['"](?:\s*(?:&&|\|\|)\s*\1\s*(?:===|!==)\s*['"][A-Za-z]{2,}['"])+/g;

function loopBodies(source: string): string[] {
  const bodies: string[] = [];
  const start = /for\s*\(/g;
  for (const match of source.matchAll(start)) {
    const open = source.indexOf('{', match.index ?? 0);
    if (open < 0) continue;
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          bodies.push(source.slice(open, i + 1));
          break;
        }
      }
    }
  }
  return bodies;
}

function keywordListShapes(source: string): string[] {
  const text = stripComments(source);
  const found = [...text.matchAll(WORD_COMPARE)].map((hit) => hit[0].replace(/\s+/g, ' '));
  const compare = /\b([A-Za-z_][\w]*)\s*(?:===|!==)\s*['"]([A-Za-z]{2,})['"]/g;
  for (const body of loopBodies(text)) {
    const words = new Map<string, Set<string>>();
    for (const hit of body.matchAll(compare)) {
      const ident = hit[1] ?? '';
      const word = hit[2] ?? '';
      const set = words.get(ident) ?? new Set<string>();
      set.add(word);
      words.set(ident, set);
    }
    for (const [ident, set] of words) {
      if (set.size >= 2) found.push(`loop ${ident}: ${[...set].sort().join('|')}`);
    }
  }
  return found;
}

describe('keyword lists written as loops or string comparisons', () => {
  it('do not grow in intake reply-checking past main', () => {
    const found: Record<string, string[]> = {};
    const hits = keywordListShapes(readFileSync(join(REPO_ROOT, INTAKE_REPLY_CHECK), 'utf8'));
    if (hits.length > 0) found[INTAKE_REPLY_CHECK] = hits;
    expect(found).toEqual(INTAKE_REPLY_BASELINE);
  });

  it('positive control: the 1b4de4981 loop and separate comparisons fail the scan', () => {
    const loop = `
function offersActivityChoices(sentence: string): boolean {
  const words = sentenceWords(sentence);
  let sawChoice = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word !== 'or' && word !== 'ou') continue;
    const next = words[i + 1];
    if (next === 'not' || next === 'no' || next === 'non' || next === 'pas') return false;
    sawChoice = true;
  }
  return sawChoice;
}
`;
    expect(keywordListShapes(loop).length).toBeGreaterThan(0);
    expect(
      keywordListShapes("if (word === 'or' || word === 'ou') return true;").length,
    ).toBeGreaterThan(0);
    expect(keywordListShapes("if (step === 'google') return true;")).toEqual([]);
    expect(keywordListShapes('const n = /(yes|no)/;')).toEqual([]);
  });
});
