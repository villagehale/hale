import { platformFromUa } from '~/lib/chooser';
import { primaryTextTarget } from '~/lib/primary-cta';
import { buildSmsBody, encodeComposerBody } from '~/lib/text-entry';

/**
 * Instagram and Facebook open villagehale.com in their own browser, and that
 * browser swallows `sms:` links. The door still builds the composer link with
 * the helpers the rest of the site uses. This module only decides what a tap
 * does when that link cannot leave the webview.
 *
 * Android: an `intent:` URI asks the system to open the SMS app with the same
 * body (`smsto:` plus `sms_body`). iOS has no equivalent that Meta's webview
 * will honour — device checks in 2026 found `x-safari-https` and the other
 * escapes stay inside the app — so the tap still points at `sms:` (some
 * versions hand it off) and, when the page is still visible, copies the number.
 * The confirmation is the caller's job. The number is never rendered.
 */

export type MetaInApp = 'instagram' | 'facebook';

const CRAWLER = /facebookexternalhit|meta-externalagent/i;
const INSTAGRAM = /Instagram/i;
/** The Facebook app's own tokens. Not the link-preview crawler. */
const FACEBOOK_APP = /FBAN|FBAV|FB_IAB|FBIOS|FB4A/i;

/** How long a blocked handoff is given before the copy confirmation shows. */
export const TEXT_HALE_COPY_CONFIRM_MS = 700;

/**
 * The in-app browser a parent is actually using. `facebookexternalhit` is the
 * link-preview crawler, not a person, so it is not one of these.
 */
export function metaInAppBrowser(ua: string | null | undefined): MetaInApp | null {
  if (!ua || CRAWLER.test(ua)) return null;
  if (INSTAGRAM.test(ua)) return 'instagram';
  if (FACEBOOK_APP.test(ua)) return 'facebook';
  return null;
}

/**
 * Android's SMS composer as an intent URI.
 *
 * `intent:<number>#Intent;scheme=smsto;...` is the form Chrome hands the system:
 * the number keeps its leading `+`, and the scheme is applied because the data
 * part has none. `S.sms_body` is percent-encoded, including the apostrophe, so
 * a `;` in a body cannot split the intent parameters. No package is pinned, so
 * the phone's own messaging app handles it. No browser fallback: a failed
 * intent must not reload this page inside the webview.
 */
export function androidSmsIntentHref(number: string, body: string | null): string {
  const parts = ['scheme=smsto', 'action=android.intent.action.SENDTO'];
  if (body) parts.push(`S.sms_body=${encodeComposerBody(body)}`);
  return `intent:${number}#Intent;${parts.join(';')};end`;
}

export interface TextHalePlan {
  href: string;
  composer: boolean;
  /** Copy the number when this webview is likely to swallow the link. */
  copyNumber: boolean;
}

/**
 * Where a Text Hale tap goes.
 *
 * A normal browser gets {@link primaryTextTarget} unchanged, so desktop and
 * Safari/Chrome stay on the door they have today. An Instagram or Facebook
 * webview on Android navigates to the SMS intent. The same webview on iPhone
 * or iPad keeps the `sms:` link. Either way the copy is armed, and it confirms
 * only if the page is still showing.
 */
export function textHalePlan(input: {
  ua: string | null;
  smsNumber: string;
  prefill: string | null;
  source: string | null;
  textPath: string;
}): TextHalePlan {
  const target = primaryTextTarget({
    platform: platformFromUa(input.ua),
    smsNumber: input.smsNumber,
    prefill: input.prefill,
    source: input.source,
    textPath: input.textPath,
  });
  const app = metaInAppBrowser(input.ua);
  if (!app || !target.composer) {
    return { href: target.href, composer: target.composer, copyNumber: false };
  }
  if (platformFromUa(input.ua) === 'android') {
    const body = input.prefill === null ? null : buildSmsBody(input.source, input.prefill);
    return { href: androidSmsIntentHref(input.smsNumber, body), composer: true, copyNumber: true };
  }
  return { href: target.href, composer: true, copyNumber: true };
}

/**
 * Copy the number during the tap (the clipboard needs the gesture), then
 * confirm only if the page did not leave. A denied copy confirms nothing.
 * A plan that does not arm the copy does not touch the clipboard.
 */
export function armInAppCopy(input: {
  plan: TextHalePlan;
  number: string;
  writeText: (text: string) => Promise<void>;
  stillHere: () => boolean;
  confirm: () => void;
  later: (fn: () => void, ms: number) => void;
}): void {
  if (!input.plan.copyNumber || input.number === '') return;
  void input.writeText(input.number).then(
    () => {
      input.later(() => {
        if (input.stillHere()) input.confirm();
      }, TEXT_HALE_COPY_CONFIRM_MS);
    },
    () => undefined,
  );
}
