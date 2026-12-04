import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Every Claude client must go through the tracing wrapper. Production builds
 * the client in createClaudeClient and the two doors hand it to traceAnthropic.
 * Eval builds go through evalClaudeClient, and each call is wrapEvalAnthropic.
 * A construction that skips the wrapper never emits `$ai_generation`.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
const RAW = 'new Anthropic(';
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', 'cache']);
const SOURCE_EXT = /\.(ts|tsx|mjs|js)$/;

const FACTORY = 'packages/agent/src/claude-provider.mjs';
const PRODUCTION_DOORS = new Set([
  'apps/web/lib/pipeline/client.ts',
  'apps/worker/src/anthropic/client.ts',
]);

const PRODUCTION_ROOTS = [
  'apps/web/app',
  'apps/web/lib',
  'apps/web/components',
  'apps/web/scripts',
  'apps/worker/src',
  'apps/worker/scripts',
  'packages',
];

function sourceFiles(dir: string, includeTests: boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full, includeTests));
      continue;
    }
    if (!SOURCE_EXT.test(name)) continue;
    if (!includeTests && (name.includes('.test.') || name.endsWith('.d.ts'))) continue;
    out.push(full);
  }
  return out;
}

function rel(file: string): string {
  return file.slice(REPO_ROOT.length + 1);
}

function indicesOf(src: string, token: string): number[] {
  const found: number[] = [];
  let from = 0;
  while (from < src.length) {
    const at = src.indexOf(token, from);
    if (at === -1) break;
    found.push(at);
    from = at + token.length;
  }
  return found;
}

function precedingCall(src: string, index: number, name: string): boolean {
  const before = src.slice(Math.max(0, index - 120), index).replace(/\s+/g, '');
  return before.endsWith(`${name}(`);
}

function windowHasStage(src: string, index: number): boolean {
  const window = src.slice(index, index + 280);
  const end = window.search(/\)\s*;/);
  const body = end === -1 ? window : window.slice(0, end);
  return /(?:^|[,{\s])stage\s*:/.test(body);
}

describe('every Anthropic call site goes through the tracing wrapper', () => {
  it('production `new Anthropic(` lives only in the factory, and the doors trace the client', () => {
    const strangers: string[] = [];
    const unwrapped: string[] = [];
    let factoryHits = 0;
    for (const root of PRODUCTION_ROOTS) {
      for (const file of sourceFiles(join(REPO_ROOT, root), false)) {
        const src = readFileSync(file, 'utf8');
        const path = rel(file);
        const hits = indicesOf(src, RAW).length + indicesOf(src, 'new AnthropicBedrock(').length;
        if (hits > 0 && path !== FACTORY) strangers.push(`${path} (${hits})`);
        if (path === FACTORY) factoryHits = hits;
        if (!PRODUCTION_DOORS.has(path)) continue;
        const builds =
          indicesOf(src, 'createClaudeClient(').length +
          indicesOf(src, 'createRoutedClient(').length;
        const wraps = src.match(/traceAnthropic\(/g)?.length ?? 0;
        if (builds === 0 || wraps < builds) {
          unwrapped.push(`${path} (wraps ${wraps}, builds ${builds})`);
        }
      }
    }
    expect(factoryHits).toBeGreaterThan(0);
    expect(strangers, `new Anthropic( outside the factory:\n  ${strangers.join('\n  ')}`).toEqual(
      [],
    );
    expect(
      unwrapped,
      `door did not hand its client to traceAnthropic:\n  ${unwrapped.join('\n  ')}`,
    ).toEqual([]);
  });

  it('eval clients are evalClaudeClient, and each call is wrapEvalAnthropic', () => {
    const evalRoot = join(REPO_ROOT, 'apps/worker/evals');
    const raw: string[] = [];
    const direct: string[] = [];
    const unwrapped: string[] = [];
    for (const file of sourceFiles(evalRoot, true)) {
      const src = readFileSync(file, 'utf8');
      const path = rel(file);
      for (const at of indicesOf(src, RAW)) raw.push(`${path} @${at}`);
      for (const at of indicesOf(src, 'createClaudeClient(')) {
        if (path !== 'apps/worker/evals/lib/harness.mjs') direct.push(`${path} @${at}`);
      }
      for (const at of indicesOf(src, 'evalClaudeClient(')) {
        const before = src.slice(Math.max(0, at - 40), at);
        if (/function\s+$/.test(before)) continue;
        if (!precedingCall(src, at, 'wrapEvalAnthropic')) unwrapped.push(`${path} @${at}`);
      }
    }
    expect(raw, `eval files still construct Anthropic directly:\n  ${raw.join('\n  ')}`).toEqual(
      [],
    );
    expect(direct, `createClaudeClient outside the eval door:\n  ${direct.join('\n  ')}`).toEqual(
      [],
    );
    expect(
      unwrapped,
      `eval clients that bypass wrapEvalAnthropic — they will never emit $ai_generation:\n  ${unwrapped.join('\n  ')}`,
    ).toEqual([]);
  });

  it('production budgetedAnthropic( / anthropicClient( call sites label a hale_stage', () => {
    const unlabeled: string[] = [];
    for (const root of PRODUCTION_ROOTS) {
      for (const file of sourceFiles(join(REPO_ROOT, root), false)) {
        const src = readFileSync(file, 'utf8');
        const path = rel(file);
        for (const token of ['budgetedAnthropic(', 'budgetedAiGateway('] as const) {
          for (const at of indicesOf(src, token)) {
            const before = src.slice(Math.max(0, at - 24), at);
            if (/function\s+$/.test(before)) continue;
            if (!windowHasStage(src, at)) unlabeled.push(`${path} ${token}`);
          }
        }
      }
    }
    expect(
      unlabeled,
      `call sites with no stage: label — they land in hale_stage=unattributed:\n  ${unlabeled.join('\n  ')}`,
    ).toEqual([]);
  });
});
