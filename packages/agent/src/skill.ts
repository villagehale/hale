import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { type AgentTask, isAgentTask } from './model.js';

/**
 * Skill loader.
 *
 * A skill is a markdown file with YAML frontmatter. The frontmatter is the
 * machine-readable contract (name, when to use it, the pickModel task, the tools
 * it may call); the body is the agent's instructions — the prompt. Keeping skills
 * file-based + versioned is the same discipline as hard rule #2 (prompts by
 * reference, never inline strings): the harness loads a skill by name/path, and
 * the instructions live in git, reviewable in PRs, migratable to Langfuse later.
 *
 * Frontmatter is a FIXED, simple schema we control — scalar strings plus string
 * arrays. We parse that subset directly rather than pull in a YAML dependency for
 * four keys; an out-of-spec value fails loudly, it is never silently coerced.
 */

export interface SkillMeta {
  name: string;
  whenToUse: string;
  /** Drives pickModel — must be one of the known AgentTask values. */
  task: AgentTask;
  /** Names of the tools this skill is allowed to call. */
  tools: string[];
}

export interface Skill {
  meta: SkillMeta;
  /** The markdown body — becomes the agent's system instructions. */
  instructions: string;
}

// Fixed cwd candidates. A path beside this module is rewritten to the build
// machine when the file is bundled, and a walk to the filesystem root makes
// the web compile trace every directory. These are the places the skill files
// actually live: the repo, this package, and the web app directory.
function skillsDir(): string {
  const cwd = process.cwd();
  const nested = join('packages', 'agent', 'skills');
  const candidates = [
    join(cwd, nested),
    join(cwd, 'skills'),
    join(cwd, '..', nested),
    join(cwd, '..', '..', nested),
    join(cwd, '..', '..', '..', nested),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'short-bubble.md'))) return dir;
  }
  throw new Error(`skills dir not found from cwd=${cwd}`);
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/**
 * Parse the constrained frontmatter: `key: value` lines where a value is either
 * a quoted/plain scalar or a flow array `[a, b]`, plus block arrays of `- item`
 * lines under a bare `key:`. Anything outside this shape throws.
 */
function parseFrontmatter(block: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const lines = block.split(/\r?\n/);
  let pendingListKey: string | null = null;

  for (const line of lines) {
    if (line.trim() === '') continue;

    const listItem = /^\s*-\s+(.*)$/.exec(line);
    if (listItem) {
      if (!pendingListKey) {
        throw new Error(`skill frontmatter: list item with no preceding key: "${line}"`);
      }
      (out[pendingListKey] as string[]).push(unquote(listItem[1] ?? ''));
      continue;
    }

    const kv = /^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!kv) {
      throw new Error(`skill frontmatter: malformed line: "${line}"`);
    }
    const key = kv[1] as string;
    const rawValue = (kv[2] ?? '').trim();

    if (rawValue === '') {
      out[key] = [];
      pendingListKey = key;
      continue;
    }
    pendingListKey = null;

    if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      const inner = rawValue.slice(1, -1).trim();
      out[key] = inner === '' ? [] : inner.split(',').map((s) => unquote(s.trim()));
      continue;
    }

    out[key] = unquote(rawValue);
  }

  return out;
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function expectString(fm: Record<string, string | string[]>, key: string): string {
  const value = fm[key];
  if (typeof value !== 'string') {
    throw new Error(`skill frontmatter: '${key}' must be a string`);
  }
  return value;
}

function expectStringArray(fm: Record<string, string | string[]>, key: string): string[] {
  const value = fm[key];
  if (!Array.isArray(value)) {
    throw new Error(`skill frontmatter: '${key}' must be a list`);
  }
  return value;
}

/**
 * `{{include:<partial>}}` — a marker in a skill body, replaced at load with the whole
 * of `<partial>.md` from the same directory.
 *
 * ONE mechanism, for ONE reason: a boundary that several skills state is a boundary
 * several skills can state differently. The capability table (VIL-295) is read by the
 * lane classifier that decides whether the coach is woken at all, by the coach, and by
 * the spoken turn — three surfaces that spent two weeks disagreeing about whether a
 * solids question was a 911 call, a refusal, or the job. A partial makes agreeing the
 * default and disagreeing impossible.
 *
 * Resolved at PARSE time rather than at prompt-assembly time, so the substituted text is
 * part of `skill.instructions` — which is what every eval hashes into its cache key and
 * what `skills:check` locks. A table edit therefore re-keys the corpora that read it and
 * fails the drift gate, exactly as an edit to the skill file itself does.
 *
 * ONE LEVEL, deliberately: a partial that includes a partial is a prompt whose text you
 * cannot read in one file, which is the property this whole seam exists to protect.
 */
const INCLUDE = /\{\{include:([a-z0-9-]+)\}\}/g;

function resolveIncludes(body: string, baseDir: string): string {
  const resolved = body.replace(INCLUDE, (_marker, name: string) => {
    const path = join(baseDir, `${name}.md`);
    let partial: string;
    try {
      partial = readFileSync(path, 'utf8');
    } catch {
      throw new Error(`skill file: unresolved include '{{include:${name}}}' — no ${path}`);
    }
    if (INCLUDE.test(partial)) {
      throw new Error(`skill file: partial '${name}' includes another partial — one level only`);
    }
    return partial.trim();
  });
  // A marker the regex could not read (a typo, a capital, a path) must never ship to a
  // model as literal braces — the model would read it as instructions about braces.
  if (resolved.includes('{{include')) {
    throw new Error('skill file: unresolved include marker left in the body');
  }
  return resolved;
}

/**
 * Parse a raw skill file (frontmatter + body) into a validated Skill. `baseDir` is where
 * `{{include:…}}` partials are looked up — the skill file's own directory when it was
 * loaded from one, so a relocated bundle resolves them beside the skill rather than
 * beside this compiled module.
 */
export function parseSkill(raw: string, baseDir: string = skillsDir()): Skill {
  const match = FRONTMATTER.exec(raw);
  if (!match) {
    throw new Error('skill file: missing or malformed YAML frontmatter (--- ... ---)');
  }
  const fm = parseFrontmatter(match[1] as string);
  const instructions = resolveIncludes((match[2] as string).trim(), baseDir);
  if (instructions === '') {
    throw new Error('skill file: empty instructions body');
  }

  const task = expectString(fm, 'task');
  if (!isAgentTask(task)) {
    throw new Error(`skill file: 'task' is not a known AgentTask: '${task}'`);
  }

  return {
    meta: {
      name: expectString(fm, 'name'),
      whenToUse: expectString(fm, 'whenToUse'),
      task,
      tools: expectStringArray(fm, 'tools'),
    },
    instructions,
  };
}

/**
 * Load a skill by bare name (resolved under the package's skills/ dir) or by an
 * explicit path. A bare name maps to `<skillsDir>/<name>.md`.
 */
export async function loadSkill(nameOrPath: string): Promise<Skill> {
  const path = isAbsolute(nameOrPath)
    ? nameOrPath
    : nameOrPath.includes('/') || nameOrPath.endsWith('.md')
      ? nameOrPath
      : join(skillsDir(), `${nameOrPath}.md`);
  const raw = await readFile(path, 'utf8');
  return parseSkill(raw, dirname(path));
}
