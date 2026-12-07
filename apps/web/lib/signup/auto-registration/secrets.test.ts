import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const HERE = join(import.meta.dirname, '.');
const REPO = join(HERE, '../../../../..');

const TOWNS = [
  'Denver',
  'Calvert County',
  'Tulsa',
  'Boulder',
  'Kirkland',
  'Mullica',
  'Toronto',
  'Milton',
  'Penetanguishene',
  'Montreal West',
];

const STORAGE = [
  'password_ciphertext',
  'totp_seed_ciphertext',
  'saveProviderCredentials',
  'readCredentialsForRun',
  'provider_signup_credentials',
  'browser-use-saved-card-payment',
  'secretBindings',
];

describe('VIL-926', () => {
  it('the auto-registration path does not store a password or a card', () => {
    const files = readdirSync(HERE).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    const source = files.map((name) => readFileSync(join(HERE, name), 'utf8')).join('\n');
    for (const token of STORAGE) expect(source).not.toContain(token);
  });

  it('product copy does not list the operator towns', () => {
    const product = readdirSync(HERE)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => readFileSync(join(HERE, name), 'utf8'));
    product.push(
      readFileSync(join(REPO, 'packages/agent/skills/signup-walkthrough.md'), 'utf8'),
      readFileSync(
        join(REPO, 'packages/agent/skills/auto-registration-browser-use-dry-run.md'),
        'utf8',
      ),
      readFileSync(join(REPO, 'apps/worker/prompts/judges/signup-walkthrough.md'), 'utf8'),
    );
    const source = product.join('\n');
    for (const town of TOWNS) {
      expect(source).not.toMatch(new RegExp(`\\b${town}\\b`));
    }
  });
});
