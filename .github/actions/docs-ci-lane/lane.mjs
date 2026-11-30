// Docs and CI fast lane. A pull request takes it only when every changed path
// is documentation or a workflow file. The site-only lane stays in
// scripts/ci/worker-eval-paths.mjs; this one is the same shape for a different
// set of paths, and a push or an unreadable diff keeps the full pipeline.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathsFromNameStatus } from '../../../scripts/ci/worker-eval-paths.mjs';
import { parseYaml } from './yaml.mjs';

const WORKFLOW_DIRS = ['.github/workflows', '.github/actions'];

export function normalizeRepoPath(file) {
  return String(file ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function isDocsOrCiPath(file) {
  const repoPath = normalizeRepoPath(file);
  if (repoPath.length === 0 || repoPath.startsWith('/') || repoPath.split('/').includes('..')) {
    return false;
  }
  if (repoPath === 'docs' || repoPath.startsWith('docs/')) return true;
  if (!repoPath.includes('/') && repoPath.endsWith('.md')) return true;
  return isWorkflowTreePath(repoPath);
}

export function isWorkflowTreePath(file) {
  const repoPath = normalizeRepoPath(file);
  return (
    repoPath === '.github/workflows' ||
    repoPath.startsWith('.github/workflows/') ||
    repoPath === '.github/actions' ||
    repoPath.startsWith('.github/actions/')
  );
}

export function isWorkflowYaml(file) {
  const repoPath = normalizeRepoPath(file);
  return isWorkflowTreePath(repoPath) && /\.ya?ml$/.test(repoPath);
}

// Pull requests only. An empty list or a diff the filter could not read does
// not qualify: the full pipeline runs.
export function docsCiLane(event, files) {
  return (
    event === 'pull_request' &&
    Array.isArray(files) &&
    files.length > 0 &&
    files.every(isDocsOrCiPath)
  );
}

const PASSED = new Set(['success', 'skipped']);

export function docsLanePasses({ changes, verify, tests, evals, everyEval, siteTests, docsOnly }) {
  if (docsOnly !== 'true') {
    return { ok: false, reason: 'docs/ci lane was not selected' };
  }
  if (changes !== 'success') {
    return { ok: false, reason: `path filter ${changes || 'missing'}` };
  }
  const jobs = [
    ['workspace lint, typecheck, test, build', verify],
    ['workspace tests', tests],
    ['worker evals', evals],
    ['every eval suite', everyEval],
    ['tests that read the site', siteTests],
  ];
  for (const [name, result] of jobs) {
    if (!PASSED.has(result)) {
      return { ok: false, reason: `${name} ${result || 'missing'}` };
    }
  }
  return { ok: true, reason: 'docs/ci fast lane; full pipeline skipped' };
}

export function redact(text) {
  return String(text)
    .replace(/x-access-token:[^\s@]+/g, 'x-access-token:[redacted]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/ghp_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/https?:\/\/[^\s]+/g, '[url]');
}

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr) : '';
    throw new Error(redact(`${args[0]} failed. ${stderr}`).slice(0, 400));
  }
}

function commitExists(sha, cwd) {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function ensureCommit(sha, cwd = process.cwd()) {
  if (!sha || /^0+$/.test(sha)) return false;
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return false;
  if (commitExists(sha, cwd)) return true;
  const ref = process.env.BASE_REF || '';
  if (ref && !ref.startsWith('-') && !ref.includes('..') && !ref.includes(' ')) {
    try {
      git(['fetch', '--no-tags', '--depth=1', 'origin', ref], cwd);
    } catch (err) {
      console.error(redact(err.message));
    }
    if (commitExists(sha, cwd)) return true;
  }
  try {
    git(['fetch', '--no-tags', '--depth=1', 'origin', sha], cwd);
  } catch (err) {
    console.error(redact(err.message));
    return false;
  }
  return commitExists(sha, cwd);
}

export function changedFiles(base, cwd = process.cwd()) {
  const status = git(['diff', '--name-status', '--find-renames', base, 'HEAD'], cwd);
  const lines = status.trim() ? status.trim().split('\n') : [];
  return pathsFromNameStatus(lines);
}

function yamlFilesUnder(root, dir) {
  const abs = path.join(root, dir);
  if (!existsSync(abs)) return [];
  const found = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (name.endsWith('.yml') || name.endsWith('.yaml')) found.push(full);
    }
  };
  walk(abs);
  return found;
}

export function parseWorkflowTree(root) {
  const parsed = [];
  for (const dir of WORKFLOW_DIRS) {
    for (const full of yamlFilesUnder(root, dir)) {
      const rel = path.relative(root, full).replaceAll('\\', '/');
      try {
        parseYaml(readFileSync(full, 'utf8'));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'could not parse';
        throw new Error(`${rel}: ${message}`);
      }
      parsed.push(rel);
    }
  }
  parsed.sort();
  return parsed;
}

export function runActionlint(cwd) {
  try {
    execFileSync('actionlint', ['-version'], { stdio: 'ignore' });
  } catch {
    return 'skipped';
  }
  try {
    execFileSync('actionlint', [], { cwd, stdio: 'inherit' });
  } catch {
    throw new Error('actionlint failed');
  }
  return 'passed';
}

function writeOutput(docsOnly, workflowFiles) {
  const lines = [
    `docs_only=${docsOnly ? 'true' : 'false'}`,
    `workflow_files=${workflowFiles ? 'true' : 'false'}`,
  ];
  for (const line of lines) console.info(line);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  }
}

function writeSummary(files, docsOnly, workflowFiles) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const decision = docsOnly ? 'fast lane' : 'full pipeline';
  const check = docsOnly && workflowFiles ? ' Workflow files are checked.' : '';
  const listed = files.length > 0 ? files.slice(0, 40).join('\n') : '(no file list)';
  const more = files.length > 40 ? `\n… ${files.length - 40} more` : '';
  appendFileSync(
    summary,
    `### Docs and CI path filter\n\nDecision: **${decision}**.${check}\n\n\`\`\`\n${listed}${more}\n\`\`\`\n`,
  );
}

export function mainDecide() {
  const event = process.env.GITHUB_EVENT_NAME || '';
  let files = [];
  let docsOnly = false;
  try {
    if (event !== 'pull_request') {
      console.info(`event ${event || '(none)'} is not a pull request; full pipeline`);
    } else {
      const base = process.env.BASE_SHA || '';
      if (!ensureCommit(base)) {
        console.info('diff base unavailable; full pipeline');
      } else {
        files = changedFiles(base);
        docsOnly = docsCiLane(event, files);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'failed';
    console.error(`docs/ci path filter failed closed (full pipeline): ${redact(message)}`);
    docsOnly = false;
    files = [];
  }
  const workflowFiles = docsOnly && files.some(isWorkflowTreePath);
  writeOutput(docsOnly, workflowFiles);
  writeSummary(files, docsOnly, workflowFiles);
}

function readEnv(name) {
  return process.env[name] ?? '';
}

export function mainRequired() {
  try {
    const event = process.env.GITHUB_EVENT_NAME || '';
    const base = process.env.BASE_SHA || '';
    if (readEnv('DOCS_ONLY') !== 'true') {
      throw new Error('docs/ci lane was not selected');
    }
    if (!ensureCommit(base)) throw new Error('diff base unavailable');
    const files = changedFiles(base);
    if (!docsCiLane(event, files)) {
      throw new Error('path filter said docs/ci but the diff is not');
    }
    let note = 'no workflow files to parse';
    if (files.some(isWorkflowTreePath)) {
      const parsed = parseWorkflowTree(process.cwd());
      const actionlint = runActionlint(process.cwd());
      const count = `${parsed.length} workflow file${parsed.length === 1 ? '' : 's'}`;
      note =
        actionlint === 'passed'
          ? `parsed ${count}; actionlint passed`
          : `parsed ${count}; actionlint not on PATH`;
    }
    const result = docsLanePasses({
      changes: readEnv('CHANGES_RESULT'),
      verify: readEnv('VERIFY_RESULT'),
      tests: readEnv('TEST_RESULT'),
      evals: readEnv('EVALS_RESULT'),
      everyEval: readEnv('EVERY_EVAL_RESULT'),
      siteTests: readEnv('SITE_TESTS_RESULT'),
      docsOnly: readEnv('DOCS_ONLY'),
    });
    const reason = result.ok ? `${result.reason}; ${note}` : result.reason;
    console.info(reason);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const listed = files.slice(0, 40).join('\n');
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### Lint, typecheck, test, build\n\n${reason}\n\n\`\`\`\n${listed}\n\`\`\`\n`,
      );
    }
    if (!result.ok) process.exit(1);
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : 'docs/ci lane failed');
    console.error(message);
    process.exit(1);
  }
}
