import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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
 * Resolve `<name>.md` under apps/worker/prompts from a few fixed cwd paths.
 *
 * A path beside this module is rewritten to the build machine when Next
 * bundles the orchestrator. A walk to the filesystem root makes that compile
 * trace every directory. The traced copy is shipped by
 * `outputFileTracingIncludes`. Single source of truth (rule #2).
 */
function resolvePromptPath(name: string): string {
  const file = `${name}.md`;
  const cwd = process.cwd();
  const candidates = [
    join(cwd, PROMPTS_REL, file),
    join(cwd, 'prompts', file),
    join(cwd, '..', 'prompts', file),
    join(cwd, '..', 'worker', 'prompts', file),
    join(cwd, '..', '..', 'apps', 'worker', 'prompts', file),
    join(cwd, '..', '..', '..', 'apps', 'worker', 'prompts', file),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  throw new Error(`loadPrompt: could not locate prompts/${file} from cwd=${cwd}`);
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
