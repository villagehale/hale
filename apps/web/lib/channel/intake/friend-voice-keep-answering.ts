import { isEnabled } from '@hale/flags';

/**
 * VIL-883. An onboarding reply the judge refused twice is asked again.
 *
 * Off unless FRIEND_VOICE_KEEP_ANSWERING_ENABLED is exactly `true`. Dark, the
 * full draft and one short retry are the whole turn: both unusable, nothing is
 * sent. Lit, up to two more short drafts follow. The first usable one goes out.
 * If every draft is unusable, nothing is sent and #ops is paged, the same as
 * today. This module writes no sentence of its own.
 */
export const FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV = 'FRIEND_VOICE_KEEP_ANSWERING_ENABLED';

/** Exact `true`. A trailing newline stays off. */
export function friendVoiceKeepAnsweringEnabled(): boolean {
  return isEnabled('friend-voice-keep-answering');
}
