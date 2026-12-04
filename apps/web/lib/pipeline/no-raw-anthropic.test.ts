import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * NO RAW `new Anthropic` — the structural half of the 2026-09-03 SMS reliability
 * audit's P1-7. The SDK's silent defaults are timeout 600s + 2 retries: a client
 * constructed bare may legally wait ~30 minutes, inside serverless functions that
 * get 300s — one stalled call burned the registration-verify sweep's already-spent
 * weekly claim, silently, until next Monday.
 *
 * The invariant: every Anthropic client states its budget where it is asked for,
 * and `new Anthropic` / `new AnthropicBedrock` happen in ONE file
 * (packages/agent/src/claude-provider.mjs). The web and worker doors
 * (budgetedAnthropic, budgetedAiGateway, anthropicClient) are the only production
 * callers, and each passes an explicit timeout. A code review cannot keep that
 * true as the codebase grows, so it is a test.
 *
 * Adding a file to the allowlist is a deliberate act: the justification string is
 * the reviewer's contract that the new construction site carries an explicit,
 * hosting-budget-aware timeout.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');

/** Construction tokens, paren included so prose mentions in comments don't count. */
const RAW_CONSTRUCTORS = ['new Anthropic(', 'new AnthropicBedrock('] as const;

const FACTORY = 'packages/agent/src/claude-provider.mjs';

const ALLOWLIST: Record<string, string> = {
  [FACTORY]:
    'the only Anthropic and AnthropicBedrock constructors. Callers pass a timeout through the web and worker doors',
};

/** Production callers of the factory. Eval scripts use evalClaudeClient. */
const CLIENT_DOORS = new Set([
  FACTORY,
  'packages/agent/src/model-router.mjs',
  'apps/web/lib/pipeline/client.ts',
  'apps/worker/src/anthropic/client.ts',
]);

/** Where a client could hide. Eval scripts are included: they build through evalClaudeClient. */
const SCAN_ROOTS = [
  'apps/web/app',
  'apps/web/lib',
  'apps/web/components',
  'apps/web/scripts',
  'apps/worker/src',
  'apps/worker/scripts',
  'apps/worker/evals',
  'packages',
];

const PRODUCTION_ROOTS = SCAN_ROOTS.filter((root) => root !== 'apps/worker/evals');

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo']);
const SOURCE_EXT = /\.(ts|tsx|mjs|js)$/;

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

function filesContaining(token: string, roots: readonly string[]): string[] {
  const found: string[] = [];
  for (const root of roots) {
    const abs = join(REPO_ROOT, root);
    if (!existsSync(abs)) continue;
    for (const file of sourceFiles(abs)) {
      if (readFileSync(file, 'utf8').includes(token)) {
        found.push(file.slice(REPO_ROOT.length + 1));
      }
    }
  }
  return found.sort();
}

function filesConstructingClients(): string[] {
  const found = new Set<string>();
  for (const token of RAW_CONSTRUCTORS) {
    for (const file of filesContaining(token, SCAN_ROOTS)) found.add(file);
  }
  return [...found].sort();
}

describe('no raw new Anthropic outside the budgeted construction site (audit P1-7)', () => {
  const found = filesConstructingClients();

  it('positive control: the scanner sees the factory', () => {
    // A scan that cannot find the factory is a broken scanner, not a clean repo.
    expect(found).toContain(FACTORY);
  });

  it('no file constructs an Anthropic client outside the allowlist', () => {
    const strangers = found.filter((file) => !(file in ALLOWLIST));
    expect(
      strangers,
      `These files call \`new Anthropic(\` or \`new AnthropicBedrock(\` directly. The SDK's silent defaults (600s timeout, 2 retries) outlive every serverless window this app runs in.
Construct through createClaudeClient() from the factory, via budgetedAnthropic() or anthropicClient(), with an explicit budget sized to the hosting function's maxDuration:
  ${strangers.join('\n  ')}`,
    ).toEqual([]);
  });

  it('the allowlist carries no stale entries', () => {
    const foundSet = new Set(found);
    const stale = Object.keys(ALLOWLIST).filter((file) => !foundSet.has(file));
    expect(
      stale,
      `These ALLOWLIST entries no longer construct a client — remove them so the list stays the real inventory:
  ${stale.join('\n  ')}`,
    ).toEqual([]);
  });
});

describe('Claude clients are only built from the budgeted doors', () => {
  const found = [
    ...new Set([
      ...filesContaining('createClaudeClient(', PRODUCTION_ROOTS),
      ...filesContaining('createRoutedClient(', PRODUCTION_ROOTS),
    ]),
  ].sort();

  it('positive control: the scanner sees both production doors', () => {
    expect(found).toContain('apps/web/lib/pipeline/client.ts');
    expect(found).toContain('apps/worker/src/anthropic/client.ts');
  });

  it('no other production file builds a Claude client', () => {
    const strangers = found.filter((file) => !CLIENT_DOORS.has(file));
    expect(
      strangers,
      `These files call createClaudeClient() or createRoutedClient() and can skip the timeout budget. Call budgetedAnthropic() or anthropicClient() instead:\n  ${strangers.join('\n  ')}`,
    ).toEqual([]);
  });
});
