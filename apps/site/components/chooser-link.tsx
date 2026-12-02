'use client';

import { useEffect, useState } from 'react';
import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { reportMetaLeadTap } from '~/lib/analytics/meta-lead-client';
import { useAnalytics } from '~/lib/analytics/posthog-provider';
import { readFirstTouchSourceCode } from '~/lib/analytics/source-code';
import { armInAppCopy, textHalePlan } from '~/lib/in-app-text';

/**
 * The primary "Text Hale" door — header pill, hero, closing band, and every
 * other door that says Text Hale.
 *
 * First paint and no-JS are the /text page (carrying `?s=` when the server
 * already validated one). An `sms:` link is a dead click on Windows and Linux,
 * so the HTML never contains one. After hydration, iPhone, iPad, Mac, and
 * Android retarget the same anchor at the messaging app, prefilled, in the
 * form that OS reads (`&body=` on Apple, `?body=` on Android). Instagram and
 * Facebook swallow that link: Android navigates to an SMS intent, and either
 * app copies the number when the page is still showing. The label does not
 * change until that copy confirms, so the upgrade does not move layout. The
 * click event follows the href: `cta_message_click` while it is a navigation,
 * `cta_text_click` once it opens a composer. One tap, one event — the copy is
 * not a second one.
 *
 * THE BODY-TOKEN SEAM (poster attribution): the `(via <code>)` token comes from
 * the remembered first-touch code, falling back to the server-validated `source`
 * when storage is empty. That reader keeps a co-parent join tag (`join-` + 32
 * hex). Analytics and the checkout cookie drop that tag; this door must not.
 * Without JS the /text link still carries the server's code.
 */
export function ChooserLink({
  locale,
  placement,
  className,
  children,
  smsNumber,
  prefill,
  source = null,
  copiedLabel = 'Copied',
}: {
  locale: Locale;
  placement: string;
  className?: string;
  children: React.ReactNode;
  /** Already-validated E.164, or '' when the number is not live. */
  smsNumber: string;
  /** Locked composer body for this locale, or null for an empty composer. The server
   * passes it; this client component does not load the message bundles. */
  prefill: string | null;
  /** A `?s=` code the server already validated. The no-JS href carries it. */
  source?: string | null;
  /** Shown after a blocked in-app tap copies the number. Never the digits. */
  copiedLabel?: string;
}) {
  const capture = useAnalytics();
  const base = localeHref(locale, '/text');
  const [target, setTarget] = useState(
    textHalePlan({
      ua: null,
      smsNumber,
      prefill,
      source,
      textPath: base,
    }),
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let storage: Pick<Storage, 'getItem' | 'setItem'> | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // Safari private mode / locked-down browsers: URL-only attribution — the
      // named degrade the source-code module documents, not a swallowed bug.
      storage = null;
    }
    const code = readFirstTouchSourceCode(window.location.search, storage) ?? source;
    const ua = typeof navigator === 'undefined' ? null : (navigator.userAgent ?? null);
    setTarget(
      textHalePlan({
        ua,
        smsNumber,
        prefill,
        source: code,
        textPath: base,
      }),
    );
  }, [base, smsNumber, prefill, source]);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(id);
  }, [copied]);

  return (
    <a
      href={target.href}
      className={className}
      data-cta={target.composer ? 'cta_text_click' : 'cta_message_click'}
      data-cta-placement={placement}
      {...(target.composer ? { 'data-cta-channel': 'sms' as const } : {})}
      onClick={() => {
        capture(
          target.composer ? 'cta_text_click' : 'cta_message_click',
          target.composer
            ? { cta_placement: placement, channel: 'sms' }
            : { cta_placement: placement },
        );
        reportMetaLeadTap();
        armInAppCopy({
          plan: target,
          number: smsNumber,
          writeText: writeClipboard,
          stillHere: () => document.visibilityState !== 'hidden',
          confirm: () => setCopied(true),
          later: (fn, ms) => {
            window.setTimeout(fn, ms);
          },
        });
      }}
    >
      {copied ? copiedLabel : children}
    </a>
  );
}

/** The clipboard needs the tap's gesture. A missing or throwing API is a denied copy. */
function writeClipboard(text: string): Promise<void> {
  try {
    const clip = navigator.clipboard;
    if (!clip || typeof clip.writeText !== 'function') {
      return Promise.reject(new Error('clipboard'));
    }
    return clip.writeText.call(clip, text);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error('clipboard'));
  }
}
