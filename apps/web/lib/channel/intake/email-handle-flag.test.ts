import { expect, it } from 'vitest';
import { EMAIL_HANDLE_INTAKE_ENV, emailHandleIntakeEnabled } from './email-handle-flag';

it('is on only for the exact string true', () => {
  expect(emailHandleIntakeEnabled({})).toBe(false);
  for (const value of ['true\n', 'TRUE', '1', 'false', '']) {
    expect(emailHandleIntakeEnabled({ [EMAIL_HANDLE_INTAKE_ENV]: value })).toBe(false);
  }
  expect(emailHandleIntakeEnabled({ [EMAIL_HANDLE_INTAKE_ENV]: 'true' })).toBe(true);
});
