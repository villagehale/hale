import { haleTextsHref } from '~/lib/channel/connect/hale-texts-href';
import type { LoginLinkPurpose } from './store';

/** The one fixed line on a spent or expired /l/<code> page. */
export const SPENT_LINK_LINE = 'This link has expired. Text Hale for a fresh one.';

/** A provider name this short stays one phrase in the heading. */
export const LOGIN_HEADING_NAME_ONE_LINE = 24;

/**
 * A name of {@link LOGIN_HEADING_NAME_ONE_LINE} characters or fewer is joined
 * with non-breaking spaces, so the heading breaks around it. A longer name
 * keeps ordinary spaces and wraps.
 */
export function loginHeadingProvider(name: string): string {
  if (name.length > LOGIN_HEADING_NAME_ONE_LINE) return name;
  return name.replaceAll(' ', '\u00a0');
}

/**
 * Static web UI copy for /l/<code>. Model-written SMS is a different surface, and so is the
 * card's preview in the thread: its words come from the notice writer (page.tsx).
 * The lock line says what is true: Hale decrypts the login on its own servers to sign
 * in for the parent, so it never claims the login stays on the device.
 */
export const LOGIN_PAGE_COPY = {
  /** Known organization: "Hale needs your City of Toronto login". A short name stays one phrase. */
  heading: (provider: string) => `Hale needs your ${loginHeadingProvider(provider)} login`,
  /** No organization name: the host, and the heading wraps. */
  fallbackHeading: (host: string) => `Hale needs your login for ${host}`,
  opens: (local: string) => `opens ${local}`,
  finishing: (session: string | null) =>
    session ? `to finish signing up for ${session}` : 'to finish signing up',
  username: 'Username',
  password: 'Password',
  totpPrompt: 'Uses a code app?',
  totp: '2-step code key (if your account uses one)',
  totpError: "That key didn't work. Check it, or leave it blank.",
  formError: 'Check the username and password.',
  retryError: "Couldn't save. Try again.",
  save: 'Save',
  notNow: 'Not now',
  lockLine: (host: string, retentionDays: number) =>
    `Encrypted and stored by Hale. Used only to sign in to ${host} for you. Deleted after ${retentionDays} days unless a registration there is still open.`,
  savedHeading: 'Saved',
  savedLine: (host: string) => `Hale can sign in to ${host} now.`,
  backToHale: 'Back to Hale',
} as const;

/**
 * VIL-718 · static web UI chrome for a takeover card's page (buttons and states), like the
 * login page above. The heading and the line under it are the card's own words, which the
 * model wrote in the parent's language; with none, the heading is the bare host. Nothing here
 * is a text to the parent, and nothing claims what happens to what they type.
 */
export const TAKEOVER_PAGE_COPY = {
  open: (host: string) => `Open ${host}`,
  opening: 'Opening…',
  openError: "Couldn't open it. Try again.",
  frameTitle: (host: string) => `${host} in Hale's browser`,
  fullScreen: 'Open full screen',
  done: "I'm done",
  doneError: "Couldn't reach Hale. Try again.",
  doneHeading: 'thanks',
  doneLine: 'Hale is picking it back up.',
  backToHale: 'back to Hale',
} as const;

/** The line under the page heading: the session and the open. Page chrome, never the preview. */
export function loginPurposeLine(purpose: LoginLinkPurpose | null): string | null {
  if (!purpose) return null;
  if (!purpose.opensAt) return LOGIN_PAGE_COPY.finishing(purpose.sessionLabel);
  const opens = LOGIN_PAGE_COPY.opens(purpose.opensAt.local);
  return purpose.sessionLabel ? `${purpose.sessionLabel} · ${opens}` : opens;
}

export function backToHaleHref(): string | null {
  return haleTextsHref();
}
