import type { GoogleFetch } from '~/lib/integrations/sync';
import { fetchGmailPlainMessage } from '~/lib/sentinel/fetch-body';

/**
 * Plain text the family screen hands the judge, instead of the subject and snippet.
 *
 * The sweep stores a metadata envelope, so the old screen was subject plus snippet
 * cut at 500 characters. The body was fetched only after a `kid` verdict, which
 * these messages never earned, so a date correction near 2,000 characters and a
 * party line near 3,000 never reached the model. `fetchGmailPlainMessage` reads
 * HTML when the plain part is a stub, and one PDF when the body still has no
 * useful content.
 *
 * 8,000 characters, from the start. That is the top of the 6–8k band: it keeps
 * those two offsets with the opening of the message still attached, and it is
 * about two thousand tokens on the one judge call this screen already makes.
 * The tail past 8,000 is not read. No keyword list picks a window; the head is
 * what is kept, because that is where those signals sit and a digest's tail is
 * the footer.
 *
 * Reads are one at a time in this process, with a gap between them. A 429 or a
 * 403 closes further reads for a minute and comes back `held`, so a sweep cannot
 * burst the project quota and does not store a verdict on the snippet. The text
 * is not logged and not stored (rule #1).
 */
export const SCREEN_MAIL_BODY_CAP = 8_000;

/** Minimum space between classifier body reads in this process. */
export const SCREEN_MAIL_GAP_MS = 200;

/** After a quota response, further reads in this process wait out the minute. */
export const SCREEN_MAIL_QUOTA_PAUSE_MS = 60_000;

const INVISIBLE =
  /\u00AD|\u034F|\u061C|\u180E|[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069]|\uFEFF/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  agrave: 'à',
  acirc: 'â',
  ccedil: 'ç',
  rsquo: '\u2019',
  lsquo: '\u2018',
  mdash: '\u2014',
  ndash: '\u2013',
};

function codePoint(code: number): string | null {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return null;
  if (code >= 0xd800 && code <= 0xdfff) return null;
  return String.fromCodePoint(code);
}

/** Gmail leaves `&#39;` and zero-width padding in text the model would otherwise read. */
export function screenMailText(raw: string): string {
  let text = raw.replace(/&amp;/gi, '&');
  text = text.replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
    return codePoint(Number.parseInt(hex, 16)) ?? match;
  });
  text = text.replace(/&#(\d+);/g, (match, digits: string) => {
    return codePoint(Number.parseInt(digits, 10)) ?? match;
  });
  text = text.replace(/&([a-z]+);/gi, (match, name: string) => {
    return NAMED_ENTITIES[name.toLowerCase()] ?? match;
  });
  return text
    .replace(INVISIBLE, '')
    .replace(/\u00A0/g, ' ')
    .slice(0, SCREEN_MAIL_BODY_CAP);
}

function quotaStatus(err: unknown): 429 | 403 | null {
  if (!(err instanceof Error)) return null;
  if (err.message === 'gmail messages.get 429') return 429;
  if (err.message === 'gmail messages.get 403') return 403;
  return null;
}

let tail: Promise<void> = Promise.resolve();
let nextAt = 0;
let quietUntil = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Test isolation. Production never resets the pace. */
export function resetScreenMailPace(): void {
  tail = Promise.resolve();
  nextAt = 0;
  quietUntil = 0;
}

export interface GmailScreenInput {
  /** Capped plain-text body. The only text the judge is handed as the item. */
  title: string;
  sender: string | null;
}

/**
 * The only way to build what the judge reads. `plain` is the body
 * `fetchGmailPlainMessage` returned. Subject and snippet are not an input.
 */
export function gmailScreenInput(plain: string, from: string | null): GmailScreenInput {
  const sender = from?.trim() ?? '';
  return { title: screenMailText(plain), sender: sender.length > 0 ? sender : null };
}

/**
 * The only Gmail read for that input: one full message, then `gmailScreenInput`.
 * The sweep and the manual rejudge both call this. `held` is a quota pause:
 * the caller retries later and does not judge anything else.
 */
export async function readGmailScreen(
  messageId: string,
  accessToken: string,
  googleFetch: GoogleFetch,
): Promise<GmailScreenInput | 'held'> {
  const turn = tail.then(async () => {
    if (Date.now() < quietUntil) return 'held' as const;
    const wait = nextAt - Date.now();
    if (wait > 0) await sleep(wait);
    nextAt = Date.now() + SCREEN_MAIL_GAP_MS;
    try {
      const message = await fetchGmailPlainMessage(messageId, accessToken, googleFetch);
      return gmailScreenInput(message.plain, message.from);
    } catch (err) {
      const status = quotaStatus(err);
      if (status !== null) {
        quietUntil = Date.now() + SCREEN_MAIL_QUOTA_PAUSE_MS;
        console.error({ status }, 'gmail screen: quota, further body reads held');
        return 'held' as const;
      }
      throw err;
    }
  });
  tail = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}
