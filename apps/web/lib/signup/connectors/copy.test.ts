import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SIGNUP_DIR = fileURLToPath(new URL('..', import.meta.url));

const RETIRED = [
  "You're signed up for {session} with {provider}",
  "I couldn't finish {session} with {provider}",
  "C'est fait pour {session} avec {provider}",
  "Je n'ai pas pu terminer {session} avec {provider}",
];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(readFileSync(path, 'utf8'));
  }
  return out;
}

describe('partnership booking copy', () => {
  it('has no fixed parent line left to send', () => {
    const files = sources(SIGNUP_DIR);
    expect(files.length).toBeGreaterThan(0);
    for (const source of files) {
      for (const line of RETIRED) expect(source).not.toContain(line);
    }
    expect(readFileSync(join(SIGNUP_DIR, 'connectors/copy.ts'), 'utf8')).not.toMatch(
      /export const PARTNERSHIP_/,
    );
  });
});
