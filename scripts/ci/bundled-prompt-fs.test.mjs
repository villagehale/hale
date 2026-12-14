import { describe, expect, it } from 'vitest';
import {
  bundledPromptFsReads,
  isBundledPromptFsRead,
  shortBubbleDrift,
} from './bundled-prompt-fs.mjs';

describe('bundled prompt reads', () => {
  it('rejects an import.meta.url read of a skill file', () => {
    const source = `
      import { readFileSync } from 'node:fs';
      import { dirname } from 'node:path';
      import { fileURLToPath } from 'node:url';
      const path = dirname(fileURLToPath(import.meta.url)) + '/skills/short-bubble.md';
      readFileSync(path, 'utf8');
    `;
    expect(isBundledPromptFsRead(source)).toBe(true);
  });

  it('allows a cwd walk that does not use import.meta.url', () => {
    const source = `
      import { readFile } from 'node:fs/promises';
      const path = process.cwd() + '/packages/agent/skills/coach.md';
      await readFile(path, 'utf8');
    `;
    expect(isBundledPromptFsRead(source)).toBe(false);
  });

  it('finds no bundled prompt reads, and the inlined skill matches the file', async () => {
    expect(bundledPromptFsReads()).toEqual([]);
    expect(await shortBubbleDrift()).toBeNull();
  });
});
