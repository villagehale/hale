import {
  PROVIDER_PASSWORD_ALIAS,
  PROVIDER_TOTP_ALIAS,
  PROVIDER_USERNAME_ALIAS,
} from '../credentials/bindings';
import type { BrowserUseRunEvent } from './client';
import { browserUseSavedSignInEnabled } from './flag';

/** Appended only while the saved-sign-in flag is on and the run holds a saved login. */
export const SAVED_SIGNIN_SKILL = 'browser-use-saved-signin';

const SIGN_IN_ALIASES = new Set([
  PROVIDER_USERNAME_ALIAS,
  PROVIDER_PASSWORD_ALIAS,
  PROVIDER_TOTP_ALIAS,
]);

/**
 * A typed email that is not an alias. Used only to reject an invented sign-in;
 * the matched text is never logged or returned.
 */
const EMAIL_LITERAL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export interface SavedSignInWatch {
  usernameTyped: boolean;
  passwordTyped: boolean;
  inventedEmail: boolean;
}

export function emptySavedSignInWatch(): SavedSignInWatch {
  return { usernameTyped: false, passwordTyped: false, inventedEmail: false };
}

/**
 * Appends the saved-sign-in skill when the flag is on and this run holds a login.
 * Flag off, or no credentials: the task is unchanged.
 */
export async function withSavedSignIn(
  deps: { loadTask: (skill: string) => Promise<string> },
  task: string,
  credentials: { username: string; password: string } | null | undefined,
): Promise<string> {
  if (!browserUseSavedSignInEnabled() || !credentials) return task;
  return `${task}\n\n${await deps.loadTask(SAVED_SIGNIN_SKILL)}`;
}

/** True when this run should watch for an invented sign-in. */
export function watchingSavedSignIn(
  credentials: { username: string; password: string } | null | undefined,
): boolean {
  return browserUseSavedSignInEnabled() && Boolean(credentials);
}

/**
 * Reads one Browser Use event for saved-sign-in aliases and invented emails.
 * Secret values are never read: `secret.typed` carries only the alias.
 */
export function noteSavedSignInEvent(
  watch: SavedSignInWatch,
  event: BrowserUseRunEvent,
  allowedEmails: readonly string[] = [],
): SavedSignInWatch {
  if (event.type === 'secret.typed') {
    const secret = event.data.secret;
    const alias =
      secret && typeof secret === 'object' && !Array.isArray(secret)
        ? (secret as { alias?: unknown }).alias
        : undefined;
    if (alias === PROVIDER_USERNAME_ALIAS) watch.usernameTyped = true;
    if (alias === PROVIDER_PASSWORD_ALIAS) watch.passwordTyped = true;
    return watch;
  }
  const typed = toolInputText(event);
  if (!typed) return watch;
  if (inventedEmailIn(typed, allowedEmails)) watch.inventedEmail = true;
  return watch;
}

export function readSavedSignInEvents(
  events: readonly BrowserUseRunEvent[],
  allowedEmails: readonly string[] = [],
): SavedSignInWatch {
  const watch = emptySavedSignInWatch();
  for (const event of events) noteSavedSignInEvent(watch, event, allowedEmails);
  return watch;
}

function toolInputText(event: BrowserUseRunEvent): string | null {
  if (event.type !== 'core.event') return null;
  const part = event.data.part;
  if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
  const state = (part as { state?: unknown }).state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const input = (state as { input?: unknown }).input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try {
    return JSON.stringify(input);
  } catch {
    return null;
  }
}

function inventedEmailIn(text: string, allowedEmails: readonly string[]): boolean {
  const allowed = new Set(
    allowedEmails.map((email) => email.trim().toLowerCase()).filter((email) => email.length > 0),
  );
  const matches = text.match(EMAIL_LITERAL) ?? [];
  for (const match of matches) {
    const value = match.toLowerCase();
    if (SIGN_IN_ALIASES.has(value)) continue;
    if (allowed.has(value)) continue;
    return true;
  }
  return false;
}
