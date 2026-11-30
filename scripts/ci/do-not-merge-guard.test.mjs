import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { doNotMergeReason, parseLabelNames } from './do-not-merge-guard.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'do-not-merge-guard.mjs');

const intoMain = { eventName: 'pull_request', base: 'main' };

describe('doNotMergeReason', () => {
  it('blocks the spaced and hyphenated marker in any case', () => {
    for (const title of ['DO NOT MERGE', 'do not merge', 'Do Not Merge', 'DO  NOT   MERGE']) {
      expect(doNotMergeReason({ ...intoMain, title })).toBe(
        'DO NOT MERGE: pull request into main is blocked (title).',
      );
    }
    for (const body of ['do-not-merge', 'DO-NOT-MERGE', 'please DO-NOT-MERGE this']) {
      expect(doNotMergeReason({ ...intoMain, body })).toBe(
        'DO NOT MERGE: pull request into main is blocked (body).',
      );
    }
  });

  it('blocks a label named do-not-merge, in any case, and not a longer name', () => {
    expect(doNotMergeReason({ ...intoMain, labels: ['flags-on', 'DO-NOT-MERGE'] })).toBe(
      'DO NOT MERGE: pull request into main is blocked (label).',
    );
    expect(doNotMergeReason({ ...intoMain, labels: [' Do-Not-Merge '] })).toBe(
      'DO NOT MERGE: pull request into main is blocked (label).',
    );
    expect(doNotMergeReason({ ...intoMain, labels: ['do-not-merge-later', 'bug'] })).toBeNull();
  });

  it('names every place the marker showed up, on one line', () => {
    const reason = doNotMergeReason({
      ...intoMain,
      title: '[DO NOT MERGE] guard test',
      body: 'body says do-not-merge',
      labels: ['do-not-merge'],
    });
    expect(reason).toBe('DO NOT MERGE: pull request into main is blocked (title, body, label).');
    expect(reason?.includes('\n')).toBe(false);
  });

  it('leaves other bases, pushes, and unmarked pull requests alone', () => {
    expect(
      doNotMergeReason({ eventName: 'pull_request', base: 'feature/stack', title: 'DO NOT MERGE' }),
    ).toBeNull();
    expect(
      doNotMergeReason({ eventName: 'pull_request', base: 'production', title: 'DO NOT MERGE' }),
    ).toBeNull();
    expect(doNotMergeReason({ eventName: 'push', base: 'main', title: 'DO NOT MERGE' })).toBeNull();
    expect(doNotMergeReason({ ...intoMain, title: 'ci: hold a blocked pull request' })).toBeNull();
    expect(doNotMergeReason({ ...intoMain, title: 'donotmerge', body: 'do_not_merge' })).toBeNull();
  });

  it('does not copy a multiline title into the reason', () => {
    const reason = doNotMergeReason({ ...intoMain, title: 'please\nDO NOT MERGE\nnow' });
    expect(reason).toBe('DO NOT MERGE: pull request into main is blocked (title).');
  });
});

describe('parseLabelNames', () => {
  it('reads a JSON list of names or label objects', () => {
    expect(parseLabelNames('["Do-Not-Merge","bug"]')).toEqual(['Do-Not-Merge', 'bug']);
    expect(parseLabelNames('[{"name":"do-not-merge"}]')).toEqual(['do-not-merge']);
    expect(parseLabelNames('')).toEqual([]);
    expect(parseLabelNames('null')).toEqual([]);
    expect(parseLabelNames(undefined)).toEqual([]);
  });

  it('fails closed when the payload is not JSON', () => {
    expect(() => parseLabelNames('not json')).toThrow('Could not read pull request labels.');
  });
});

describe('cli', () => {
  function run(env) {
    return spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  }

  it('prints one failure line for a blocked title into main', () => {
    const result = run({
      GITHUB_EVENT_NAME: 'pull_request',
      PR_BASE: 'main',
      PR_TITLE: '[DO NOT MERGE] guard test',
      PR_BODY: '',
      PR_LABELS: '[]',
    });
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split('\n')).toEqual([
      '::error::DO NOT MERGE: pull request into main is blocked (title).',
    ]);
    expect(result.stdout).toBe('');
  });

  it('exits 0 for a pull request into another branch', () => {
    const result = run({
      GITHUB_EVENT_NAME: 'pull_request',
      PR_BASE: 'feature/stack',
      PR_TITLE: '[DO NOT MERGE] guard test',
      PR_BODY: 'do-not-merge',
      PR_LABELS: '["do-not-merge"]',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('exits 0 when nothing is marked', () => {
    const result = run({
      GITHUB_EVENT_NAME: 'pull_request',
      PR_BASE: 'main',
      PR_TITLE: 'ci: hold a blocked pull request',
      PR_BODY: 'Flags-on on main posts one line when it fails.',
      PR_LABELS: '["flags-on"]',
    });
    expect(result.status).toBe(0);
  });
});
