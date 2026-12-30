import { isEnabled } from '@hale/flags';

/**
 * When on, the passport line writer sees the reply already going out and may
 * decline the extra line. Default off (`passport-ack-sees-reply` in
 * packages/flags/src/catalog.ts). Off keeps today's composer bytes.
 */
export function passportAckSeesReplyEnabled(
  familyId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('passport-ack-sees-reply', familyId, env);
}
