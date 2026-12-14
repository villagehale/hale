import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { partnershipBookedLine, partnershipFailedLine } from './copy';

const SIGNUP_DIR = fileURLToPath(new URL('..', import.meta.url));
const SEND_PATH = ['run.ts', 'copy.ts', 'handoff.ts', 'report.ts', 'handler.ts'];

describe('partnership booking copy', () => {
  it('asks the model, and leaves only with a confirmation and the reference', async () => {
    const booked = await partnershipBookedLine({
      language: 'en',
      session: 'Tue swim',
      provider: 'The Y',
      ref: 'A1',
      confirmed: true,
    });
    expect(booked.mayLeave).toBe(true);
    expect(booked.body).toContain('A1');
    expect(booked.body).toContain('Tue swim');
    expect(
      (
        await partnershipBookedLine({
          language: 'fr',
          session: 'natation',
          provider: 'Le Y',
          ref: 'A1',
          confirmed: false,
        })
      ).mayLeave,
    ).toBe(false);
    const failed = await partnershipFailedLine({
      language: 'en',
      session: 'Tue swim',
      provider: 'The Y',
      link: 'https://example.com/swim',
    });
    expect(failed.mayLeave).toBe(true);
    expect(failed.body).toContain('https://example.com/swim');
    expect(
      (
        await partnershipFailedLine({
          language: 'fr',
          session: 'natation',
          provider: 'Le Y',
          link: '',
        })
      ).mayLeave,
    ).toBe(false);
  });

  it('is never placed on a send path, and this file holds no locked sentence', () => {
    const files = readdirSync(SIGNUP_DIR).filter((name) => name.endsWith('.ts'));
    for (const name of SEND_PATH) expect(files).toContain(name);
    const here = readFileSync(new URL('./copy.ts', import.meta.url), 'utf8');
    expect(here).not.toContain("You're signed up");
    expect(here).not.toContain("C'est fait");
    expect(here).not.toContain('PARTNERSHIP_BOOKED_LINE');
    for (const name of SEND_PATH) {
      const source = readFileSync(`${SIGNUP_DIR}${name}`, 'utf8');
      expect(source, name).not.toContain('TODO-Design');
      expect(source, name).not.toContain('partnershipBookedLine');
      expect(source, name).not.toContain('partnershipFailedLine');
    }
  });
});
