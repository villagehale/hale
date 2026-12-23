import type { Database } from '@hale/db';
import type { FriendVoiceComposer, FriendVoiceResult } from './friend-voice';
import {
  intakeAppendPromptEnabled,
  intakeAppendPromptLogAfter,
} from './intake-append-prompt';
import { type IntakeSession, saveIntakeAppendPrompt } from './session';

/**
 * Lit append-prompt: keep this call's request so the next one can extend it.
 * An unsent compose is not stored, so a redrive of the same inbound resends
 * the same request. A missing session, database, or composer record is named.
 */
export async function rememberIntakeAppend(
  composer: FriendVoiceComposer | undefined,
  heard: { session?: IntakeSession | null; database?: Database },
  spoken: FriendVoiceResult,
): Promise<void> {
  if (!intakeAppendPromptEnabled()) return;
  if (spoken.source === 'unsent' || spoken.body.trim().length === 0) return;
  const request = composer?.lastAppendRequest?.() ?? null;
  if (!request) {
    console.error({ reason: 'composer_unrecorded' }, 'intake append prompt: request not recorded');
    return;
  }
  if (!heard.session || !heard.database) {
    console.error(
      { reason: !heard.session ? 'session_absent' : 'database_absent' },
      'intake append prompt: prior request not stored',
    );
    return;
  }
  const saved = await saveIntakeAppendPrompt(
    heard.database,
    heard.session,
    intakeAppendPromptLogAfter({
      priorMessages: request.priorMessages,
      userMessage: request.userMessage,
      currentJson: request.currentJson,
      haleReply: spoken.body,
    }),
  );
  if (saved !== 'saved') {
    console.error(
      { reason: saved, sessionId: heard.session.id },
      'intake append prompt: not stored',
    );
  }
}
