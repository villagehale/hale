import type { RegistrationPageFetch } from '~/lib/registration/page';
import { untrustedPageWords } from '../terms/page-words';

const PAGE_SLICE = 250_000;
const STEP_CHARS = 80;
const STEP_CAP = 6;

export type ReadPage =
  | { status: 'read'; url: string; html: string }
  | { status: 'unread'; reason: string };

function unreadReason(
  result: Exclude<RegistrationPageFetch, { outcome: 'fetched' | 'redirected' }>,
): string {
  if (result.outcome === 'failed' || result.outcome === 'busy') return result.reason;
  if (result.reason === 'redirect_refused') return 'redirect_refused';
  if (result.reason === 'http_status') return 'http_status';
  return result.reason;
}

/**
 * The page whose body we just fetched, following at most three redirects
 * through the same public-https check. The returned url is that page, not a
 * remembered one. A miss is unread: no link is texted.
 */
export async function readRegistrationPage(
  startUrl: string,
  fetchPage: (url: string) => Promise<RegistrationPageFetch>,
): Promise<ReadPage> {
  let url = startUrl;
  for (let hop = 0; hop < 4; hop += 1) {
    const result = await fetchPage(url);
    if (result.outcome === 'fetched') {
      return { status: 'read', url, html: result.body.toString('utf8').slice(0, PAGE_SLICE) };
    }
    if (result.outcome === 'redirected' && hop < 3) {
      url = result.location;
      continue;
    }
    if (result.outcome === 'redirected') return { status: 'unread', reason: 'redirect_cap' };
    return { status: 'unread', reason: unreadReason(result) };
  }
  return { status: 'unread', reason: 'redirect_cap' };
}

export function readPriceCents(html: string): number[] {
  const found: number[] = [];
  for (const match of html.matchAll(/\$\s*(\d{1,5})(?:\.(\d{2}))?/g)) {
    const dollars = Number(match[1]);
    const cents = match[2] ? Number(match[2]) : 0;
    if (Number.isInteger(dollars) && Number.isInteger(cents)) found.push(dollars * 100 + cents);
  }
  for (const match of html.matchAll(/\bdata-(?:price|total)-cents=["'](\d+)["']/gi)) {
    const cents = Number(match[1]);
    if (Number.isInteger(cents)) found.push(cents);
  }
  return found;
}

export function readDateTexts(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) {
    if (match[0]) found.push(match[0]);
  }
  const months =
    /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:,\s*\d{4})?/gi;
  for (const match of html.matchAll(months)) {
    if (match[0]) found.push(match[0]);
  }
  return found;
}

export function htmlShowsLoginWall(html: string): boolean {
  if (/<input\b[^>]*type\s*=\s*["']password["']/i.test(html)) return true;
  return /\b(sign in|log in|login)\b/i.test(html);
}

/** Short labels from the page, for the walkthrough only, under an untrusted key. */
export function pageStepLabels(html: string): string[] {
  const raw: string[] = [];
  for (const match of html.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi)) {
    raw.push(match[1] ?? '');
  }
  for (const match of html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
    raw.push(match[1] ?? '');
  }
  const steps: string[] = [];
  for (const item of raw) {
    const text = untrustedPageWords(item.replace(/<[^>]+>/g, ' '), STEP_CHARS);
    if (!text) continue;
    if (steps.includes(text)) continue;
    steps.push(text);
    if (steps.length >= STEP_CAP) break;
  }
  return steps;
}
