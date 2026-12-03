import { MARKETING_SITE_URL } from '~/lib/legal-links';
import { TEXT_START_PREFILL_EN, buildTextStartBody } from '~/lib/text-start/grammar';

/**
 * Device half of a portal "Text Hale" door. The probes match
 * apps/site/lib/chooser.ts `platformFromUa` — iPhone, iPad, and Mac open
 * Messages, Android opens its composer, and anything else stays on the
 * marketing /text page.
 */
export type MessagesPlatform = 'apple' | 'android' | 'desktop-mac' | 'desktop-other' | 'unknown';

const SOURCE_CODE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SOURCE_CODE_MAX_LENGTH = 48;

/** Locked English hello. Byte-locked to apps/site INTAKE_PREFILL. */
export const PORTAL_INTAKE_PREFILL = TEXT_START_PREFILL_EN;

export function platformFromUa(ua: string | null): MessagesPlatform {
  if (ua === null) return 'unknown';
  if (/iPhone|iPad/.test(ua)) return 'apple';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh/.test(ua)) return 'desktop-mac';
  return 'desktop-other';
}

export function messagesCapable(platform: MessagesPlatform): boolean {
  return platform === 'apple' || platform === 'android' || platform === 'desktop-mac';
}

/** Same grammar as the marketing site's `?s=` validator. Odd codes are dropped. */
export function parsePortalSourceCode(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length > SOURCE_CODE_MAX_LENGTH) return null;
  return SOURCE_CODE_PATTERN.test(raw) ? raw : null;
}

export function textPageHref(source: string | null): string {
  return source ? `${MARKETING_SITE_URL}/text?s=${source}` : `${MARKETING_SITE_URL}/text`;
}

function encodeComposerBody(body: string): string {
  return encodeURIComponent(body).replaceAll("'", '%27');
}

/**
 * `prefill === null` opens the thread with no body (the portal home button).
 * A string is the composer hello, plus `(via <code>)` when a source survived.
 * `token` adds the text-start token in that same tag. Omit it and the body
 * is the sentence the door has always built.
 */
export function selectTextHaleHref(input: {
  platform: MessagesPlatform;
  smsNumber: string;
  prefill: string | null;
  source: string | null;
  token?: string | null;
}): { href: string; composer: boolean } {
  const fallback = textPageHref(input.source);
  if (!messagesCapable(input.platform) || input.smsNumber === '') {
    return { href: fallback, composer: false };
  }
  if (input.prefill === null) {
    return { href: `sms:${input.smsNumber}`, composer: true };
  }
  const body = buildTextStartBody(input.prefill, input.source, input.token ?? null);
  const encoded = encodeComposerBody(body);
  if (input.platform === 'android') {
    return { href: `sms:${input.smsNumber}?body=${encoded}`, composer: true };
  }
  return { href: `sms:${input.smsNumber}&body=${encoded}`, composer: true };
}

/**
 * Instagram and Facebook's Android webview swallows `sms:`. The intent URI is
 * the handoff that still carries the body. The crawler is not a person tapping.
 */
function inAppAndroid(ua: string | null): boolean {
  if (!ua || /facebookexternalhit|meta-externalagent/i.test(ua)) return false;
  if (!/Android/i.test(ua)) return false;
  return /Instagram/i.test(ua) || /FBAN|FBAV|FB_IAB|FBIOS|FB4A/i.test(ua);
}

function androidSmsIntentHref(number: string, body: string): string {
  return `intent:${number}#Intent;scheme=smsto;action=android.intent.action.SENDTO;S.sms_body=${encodeComposerBody(body)};end`;
}

/** True when a tap can put the composer body on the device. Desktop stays on /text. */
export function textStartOpensComposer(ua: string | null, smsNumber: string): boolean {
  if (smsNumber === '') return false;
  if (inAppAndroid(ua)) return true;
  return messagesCapable(platformFromUa(ua));
}

/**
 * The composer href for a text-start tap, including a token when one was minted.
 * Apple and desktop Mac use `&body=`. Android uses `?body=`. Instagram and
 * Facebook on Android use an `intent:` URI. iOS in those apps keeps `&body=`.
 */
export function textStartHref(input: {
  ua: string | null;
  smsNumber: string;
  prefill: string;
  source: string | null;
  token: string | null;
}): string {
  if (inAppAndroid(input.ua) && input.smsNumber !== '') {
    return androidSmsIntentHref(
      input.smsNumber,
      buildTextStartBody(input.prefill, input.source, input.token),
    );
  }
  return selectTextHaleHref({
    platform: platformFromUa(input.ua),
    smsNumber: input.smsNumber,
    prefill: input.prefill,
    source: input.source,
    token: input.token,
  }).href;
}
