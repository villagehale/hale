import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * VIL-634 · a new hand-written teen-name regex outside the shared matcher fails.
 * `namesAny` in `@hale/types` is the one matcher. Flag-off gates go through
 * `teenNameIn`. Kid-event `hasWord` classifies activity words, not teens.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');

/** The namesAny loop: split a stored name into letter/number parts, then whole-word. */
const NAMES_ANY_SHAPE = /\.split\(\/\[\^\\p\{L\}\\p\{N\}\]\+\/u\)/;

/** A second copy of namesAny, or the pre-VIL-634 coach matcher under its old name. */
const HAND_WRITTEN_MATCHER = /function mentionsAnyName\b|function namesAny\b/;

const SHARED_MATCHER = 'packages/types/src/teen-name.ts';

const GATES_USING_SHARED: Record<string, string> = {
  'apps/web/lib/channel/coach/tools.ts': 'lookup_week titles and activities',
  'apps/web/lib/channel/linq/kid-event.ts': 'household calendar titles',
  'apps/web/lib/channel/coparent/duty/asks.ts': 'duty teenNames handling',
  'apps/web/lib/sentinel/teen-named.ts': 'email subject, snippet and body',
  'apps/web/lib/rights/export-household.ts': 'household calendar duty owner label',
};

const SCAN_ROOTS = ['apps/web/lib', 'apps/web/app', 'apps/worker/src', 'packages'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo']);
const SOURCE_EXT = /\.(ts|tsx)$/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!SOURCE_EXT.test(name)) continue;
    if (name.includes('.test.') || name.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}

function relative(full: string): string {
  return full.slice(REPO_ROOT.length + 1);
}

function filesMatching(pattern: RegExp): string[] {
  const found: string[] = [];
  for (const root of SCAN_ROOTS) {
    const abs = join(REPO_ROOT, root);
    if (!existsSync(abs)) continue;
    for (const file of sourceFiles(abs)) {
      if (pattern.test(readFileSync(file, 'utf8'))) found.push(relative(file));
    }
  }
  return found.sort();
}

/** A pattern that is the shared boundary's and nothing else. */
const SHARED_BOUNDARY =
  /^(?:nameSource|nameAnywhereSource)\([\w.]+(?:\(\))?\)$|^namesSource\(names\)$|^`\$\{EMAIL_RE\.source\}\|\(\?:\$\{namesSource\(names\)\}\)\$\{REST_OF_ADDRESS\}`$/;

/** A string method that makes a pattern of the string it is given. */
const MAKES_A_PATTERN = /\.(?:match|matchAll|search)$/;

/** How many patterns a file makes out of values it is handed: every RegExp built inside a
 * function out of anything but a constant of the module, less the shared boundary's, every
 * string put together for match, matchAll or search, and RegExp under another name. */
function patternsMade(source: string): number {
  const file = ts.createSourceFile('file.tsx', source, ts.ScriptTarget.Latest, true);
  let made = 0;
  const local = new Set<string>();
  const putTogether = new Set<string>();
  const declare = (node: ts.Node, inFunction: boolean): void => {
    if (inFunction && (ts.isVariableDeclaration(node) || ts.isParameter(node))) {
      local.add(node.name.getText(file));
      if (node.initializer && isPutTogether(node.initializer, file))
        putTogether.add(node.name.getText(file));
    }
    ts.forEachChild(node, (child) => declare(child, inFunction || ts.isFunctionLike(node)));
  };
  declare(file, false);
  const walk = (node: ts.Node, inFunction: boolean): void => {
    if (
      inFunction &&
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      /^(?:globalThis\.)?RegExp$/.test(node.expression.getText(file))
    ) {
      const pattern = node.arguments?.[0];
      if (pattern && !isConstant(pattern, local) && !SHARED_BOUNDARY.test(pattern.getText(file)))
        made += 1;
    }
    if (ts.isCallExpression(node) && MAKES_A_PATTERN.test(node.expression.getText(file))) {
      const pattern = node.arguments[0];
      if (
        pattern &&
        (isPutTogether(pattern, file) || putTogether.has(pattern.getText(file))) &&
        !isConstant(pattern, local)
      )
        made += 1;
    }
    if (ts.isVariableDeclaration(node) || ts.isParameter(node))
      if (node.initializer && /^(?:globalThis\.)?RegExp$/.test(node.initializer.getText(file)))
        made += 1;
    ts.forEachChild(node, (child) => walk(child, inFunction || ts.isFunctionLike(node)));
  };
  walk(file, false);
  return made;
}

/** A string made of others: a template, a concatenation, concat or join. */
function isPutTogether(node: ts.Expression, file: ts.SourceFile): boolean {
  return (
    ts.isTemplateExpression(node) ||
    ts.isBinaryExpression(node) ||
    (ts.isCallExpression(node) && /\.(?:concat|join)$/.test(node.expression.getText(file)))
  );
}

/** A string, or strings put together with constants of the module (WEEKDAY_WORD). */
function isConstant(node: ts.Expression, local: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node)) return /^[A-Z][A-Z0-9_]+$/.test(node.text) && !local.has(node.text);
  if (ts.isTemplateExpression(node))
    return node.templateSpans.every((span) => isConstant(span.expression, local));
  if (ts.isTaggedTemplateExpression(node))
    return node.tag.getText() === 'String.raw' && isConstant(node.template as ts.Expression, local);
  if (ts.isPropertyAccessExpression(node))
    return node.name.text === 'source' && isConstant(node.expression, local);
  return ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node);
}

describe('one teen-name matcher', () => {
  it('the detector sees a hand-written matcher and the shared namesAny loop (positive control)', () => {
    expect(
      HAND_WRITTEN_MATCHER.test('function mentionsAnyName(title: string, names: string[]) {}'),
    ).toBe(true);
    expect(HAND_WRITTEN_MATCHER.test('function namesAny(text: string, names: string[]) {}')).toBe(
      true,
    );
    expect(
      HAND_WRITTEN_MATCHER.test('function namesTeen(text: string, teenNames: string[]) {}'),
    ).toBe(false);
    expect(NAMES_ANY_SHAPE.test('for (const part of fold(name).split(/[^\\p{L}\\p{N}]+/u))')).toBe(
      true,
    );
    expect(readFileSync(join(REPO_ROOT, SHARED_MATCHER), 'utf8')).toMatch(NAMES_ANY_SHAPE);
    expect(readFileSync(join(REPO_ROOT, SHARED_MATCHER), 'utf8')).toMatch(HAND_WRITTEN_MATCHER);
  });

  it('the namesAny loop lives only in the shared matcher', () => {
    expect(filesMatching(NAMES_ANY_SHAPE)).toEqual([SHARED_MATCHER]);
  });

  it('no module writes a teen-name matcher of its own', () => {
    expect(filesMatching(HAND_WRITTEN_MATCHER)).toEqual([SHARED_MATCHER]);
  });

  /**
   * VIL-841 · a pattern made out of a value the code is handed. A child's name never belongs
   * in one: `nameSource` (@hale/types) is where a name starts and ends in every script, and a
   * pattern that is exactly its source is the one way to look for a name.
   *
   * The pattern's boundary is not read, so how it is written does not matter (`\b`, a
   * lookaround, a constant, a concatenation, none at all). A file here makes a pattern out of
   * something else, and says what and how many, so one more in the same file fails too.
   */
  const NOT_A_CHILDS_NAME: Record<string, [made: number, of: string]> = {
    'apps/web/lib/channel/coparent/duty/cadence.ts': [1, 'weekday names'],
    'apps/web/lib/channel/coparent/duty/extract.ts': [
      1,
      'an adult the model already named in a duty answer; a miss drops the claim',
    ],
    'apps/web/lib/channel/followup/voice.ts': [1, 'the place the parent asked about'],
    'apps/web/lib/channel/intake/friend-voice.ts': [
      4,
      "checks of Hale's own draft: the parent's name, an activity's title, a day",
    ],
    'apps/web/lib/channel/linq/kid-event.ts': [
      1,
      'activity words, and whether a title is about a kid',
    ],
    'apps/web/lib/channel/linq/secret-santa.ts': [
      1,
      'an adult in a gift draw, matched as a substring in unspaced scripts',
    ],
    'apps/web/lib/channel/activity/ended.ts': [
      2,
      'month abbreviations and weekday names on the family clock',
    ],
    'apps/web/lib/channel/page-date.ts': [1, 'month and weekday names'],
    'apps/web/lib/channel/reconcile/day-time.ts': [1, 'weekday names'],
    'apps/web/lib/channel/voice/crisis-check.ts': [1, 'the scripts of a language'],
    'apps/web/lib/coach/activity-query.ts': [2, 'fixed time phrases'],
    'apps/web/lib/coach/spoken-find.ts': [1, "a find's place in its title"],
    'apps/web/lib/health/framing.ts': [3, 'health terms'],
    'apps/web/lib/memory/workstream-followup.ts': [
      3,
      "checks of Hale's own draft: a word of the thread, a weekday, the adult who owns it",
    ],
    'apps/web/lib/party/guest-voice.ts': [2, 'a clock time'],
    'apps/web/lib/patched-packages.ts': [1, 'package names'],
    'apps/web/lib/signup/journey/perfectmind/portal.ts': [
      1,
      'HTML data-field names on the fake cart, not a child',
    ],
    'apps/web/lib/signup/plan/notice-writer.ts': [1, 'the host of a login page'],
    'apps/web/lib/social/age-band.ts': [1, 'age terms'],
    'apps/web/lib/testing/onboarding-live-rules.ts': [1, "a test rule: the parent's name"],
    'packages/types/src/name-in-text.ts': [2, 'the shared boundary'],
  };

  it.each([
    ['the scrub, an unspaced script', 'new RegExp(escaped, "giu")'],
    ['the scrub', 'new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "giu")'],
    ['the coach and the party', 'new RegExp(`(^|[^\\p{L}\\p{N}])${esc(name)}(?![\\p{L}])`, "giu")'],
    ['the weekly email', 'new RegExp(`(?<!\\p{L})${esc(literal)}(?!\\p{L})`, flags)'],
    ['a stamp', 'new RegExp(`\\b${esc(name)}\\b`, "i")'],
    ['titles', 'new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "iu")'],
    ['the shared matcher', 'new RegExp(`(^|[^\\p{L}\\p{N}])${esc(part)}($|[^\\p{L}\\p{N}])`, "u")'],
    ['emails', 'new RegExp(`(?<![\\p{L}\\p{N}])${esc(name)}(?![\\p{L}\\p{N}])`, "u")'],
    [
      'a login card',
      'new RegExp(`(?<![\\p{L}\\p{M}])${esc(name.trim())}(?![\\p{L}\\p{M}])`, "iu")',
    ],
    ['the classifier', "new RegExp(`\\b(?:${parts.join('|')})\\b`, 'gi')"],
    ['the reviewer', 'new RegExp(`\\b${escaped}\\b`, "i")'],
    ['a boundary in a constant', 'new RegExp(`${WB}${name}${WE}`)'],
    ['a concatenation', 'new RegExp("\\b" + name)'],
    ['a raw string', 'new RegExp(String.raw`\\b${name}\\b`)'],
    ['a pattern made elsewhere', 'new RegExp(source)'],
    ['without new', 'RegExp(`(?<!\\w)${name}`)'],
    ['through globalThis', 'new globalThis.RegExp(`(^|\\s)${name}`)'],
    ['a boundary around the shared one', 'new RegExp(`\\b${nameSource(name)}\\b`)'],
    ['a string that match makes a pattern of', 'text.match(`\\b${name}\\b`)'],
    ['matchAll', 'text.matchAll("\\b" + name)'],
    ['search', 'text?.search(`(^|\\s)${name}`)'],
    ['a string in a variable', '((own = "\\b" + name) => text.match(own))()'],
    ['concat', 'text.search("\\b".concat(name))'],
    ['join', 'text.matchAll(["\\b", name].join(""))'],
    ['another name for RegExp', '((R = RegExp) => new R(`\\b${name}`))()'],
    ['a name written as a constant', '((NAME) => new RegExp(`\\b${NAME}\\b`))(name)'],
  ])('sees a name boundary written by hand: %s', (_label, written) => {
    expect(patternsMade(`function seen(name: string) { return ${written}; }`)).toBe(1);
  });

  it.each([
    ['const read = (name: string) => new RegExp(nameSource(name), "iu");'],
    ['const read = (name: string) => new RegExp(nameAnywhereSource(name.trim()), "iu");'],
    ['const read = (names: string[]) => new RegExp(namesSource(names), "giu");'],
    ['const read = () => new RegExp("[a-z]+", "u");'],
    ['const read = (text: string) => text.match(/[a-z]+/u);'],
    ['const read = (text: string, word: RegExp) => word instanceof RegExp && text.search(word);'],
    ['const DAY = "mon|tue"; const read = () => new RegExp(`\\b${DAY}\\b`);'],
    ['const DAYS = new RegExp(`\\b(?:${WORDS.join("|")})\\b`);'],
  ])('passes %s', (written) => {
    expect(patternsMade(written)).toBe(0);
  });

  it('no module makes a pattern of its own out of a name', () => {
    const made: Record<string, number> = {};
    for (const file of filesMatching(/\bRegExp\b|\.(?:match|matchAll|search)\(/)) {
      const count = patternsMade(readFileSync(join(REPO_ROOT, file), 'utf8'));
      if (count > 0) made[file] = count;
    }
    expect(made).toEqual(
      Object.fromEntries(Object.entries(NOT_A_CHILDS_NAME).map(([file, [count]]) => [file, count])),
    );
  });

  it('every title and text gate goes through teenNameIn or namesAny', () => {
    for (const [file, reason] of Object.entries(GATES_USING_SHARED)) {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8');
      expect(source, reason).toMatch(/\b(?:teenNameIn|namesAny|teenNameSharedMatcherEnabled)\b/);
    }
  });
});
