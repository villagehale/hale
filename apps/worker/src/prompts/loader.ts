import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';

/**
 * Loads system prompts from `apps/worker/prompts/<name>.md`.
 *
 * Why on disk and not inline: project CLAUDE.md hard rule — "no inline
 * prompts in code." Markdown files are versioned in git, reviewable in
 * PRs, and migrate cleanly to Langfuse later (the loader is the only
 * call site we need to change).
 *
 * Prompts are cached after first read.
 */

const cache = new Map<string, string>();

const PROMPTS_REL = join('apps', 'worker', 'prompts');

/**
 * Resolve `<name>.md` under apps/worker/prompts by walking up from cwd.
 *
 * The server bundle rewrites a path beside this module to the build machine,
 * which is not there at runtime. The traced copy is found from cwd
 * (`outputFileTracingIncludes`). Single source of truth (rule #2).
 */
function resolvePromptPath(name: string): string {
  const file = `${name}.md`;
  let dir = process.cwd();
  const root = parse(dir).root;
  while (true) {
    const fromRepo = join(dir, PROMPTS_REL, file);
    if (existsSync(fromRepo)) return fromRepo;
    const beside = join(dir, 'prompts', file);
    if (existsSync(beside)) return beside;
    if (dir === root) break;
    dir = dirname(dir);
  }
  throw new Error(`loadPrompt: could not locate prompts/${file} from cwd=${process.cwd()}`);
}

export async function loadPrompt(name: string): Promise<string> {
  const cached = cache.get(name);
  if (cached) return cached;

  const path = resolvePromptPath(name);
  const contents = await readFile(path, 'utf8');
  cache.set(name, contents);
  return contents;
}

/** Test seam: wipe the cache so a reload picks up edits in dev. */
export function clearPromptCache(): void {
  cache.clear();
}
