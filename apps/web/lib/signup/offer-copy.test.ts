import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The locked offer sentences are gone (VIL-927). What a parent is asked is written
 * by the model. These strings stay here so the deletion is something a test can see.
 */
const SIGNUP_OFFER_SENTENCE_TODO =
  "It's {price}. Want me to try signing you up? I'll stop and hand it back if it asks for payment or a login.";
const SIGNUP_OFFER_SENTENCE_FR =
  "C'est {price}. Tu veux que j'essaie de t'inscrire? Je m'arrete et je te le remets si on demande un paiement ou une connexion.";

const DIR = fileURLToPath(new URL('.', import.meta.url));

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = `${dir}${name}`;
    if (statSync(path).isDirectory()) sources(`${path}/`, out);
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

describe('the locked signup offer sentence is gone', () => {
  it('is not in any production signup source', () => {
    const files = sources(DIR);
    expect(files.some((path) => path.endsWith('/run.ts'))).toBe(true);
    expect(files.some((path) => path.endsWith('/copy.ts'))).toBe(true);
    expect(files.some((path) => path.endsWith('/offer-copy.ts'))).toBe(false);
    for (const path of files) {
      const source = readFileSync(path, 'utf8');
      expect(source, path).not.toContain('TODO-Design');
      expect(source, path).not.toContain(SIGNUP_OFFER_SENTENCE_TODO);
      expect(source, path).not.toContain(SIGNUP_OFFER_SENTENCE_FR);
      expect(source, path).not.toContain('signupTryOffer');
      expect(source, path).not.toContain('offer-copy');
    }
  });
});
