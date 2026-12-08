'use client';

import { type MouseEvent, useEffect, useState } from 'react';
import {
  parsePortalSourceCode,
  platformFromUa,
  selectTextHaleHref,
  textStartOpensComposer,
} from '~/lib/text-hale-target';
import { mintedTextStartHref } from '~/lib/text-start/browser';

/**
 * A "Text Hale" anchor in the portal.
 *
 * The server-rendered href is the marketing /text page (with `?s=` when the
 * server validated one), so no-JS and the first paint never dead-click an
 * `sms:` link. After hydration, iPhone, iPad, Mac, and Android retarget the
 * same anchor. The label does not change.
 */
export function DeviceTextLink({
  smsNumber,
  prefill,
  source = null,
  textStart = false,
  className,
  onClick,
  children,
}: {
  /** E.164, or '' when the line is not live — then the href stays on /text. */
  smsNumber: string;
  /** null opens the existing thread with no body. A string is the composer hello. */
  prefill: string | null;
  source?: string | null;
  /**
   * Text-start door, read on the server. On, a composer tap mints a text-start
   * token before it navigates. The painted href stays token-less, so no-JS is unchanged.
   */
  textStart?: boolean;
  className?: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  const [href, setHref] = useState(
    selectTextHaleHref({
      platform: 'unknown',
      smsNumber,
      prefill,
      source,
    }).href,
  );

  useEffect(() => {
    const fromUrl = parsePortalSourceCode(
      new URLSearchParams(window.location.search).get('s') ?? undefined,
    );
    const ua = typeof navigator === 'undefined' ? null : (navigator.userAgent ?? null);
    setHref(
      selectTextHaleHref({
        platform: platformFromUa(ua),
        smsNumber,
        prefill,
        source: fromUrl ?? source,
      }).href,
    );
  }, [smsNumber, prefill, source]);

  async function openWithToken(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.();
    const ua = typeof navigator === 'undefined' ? null : (navigator.userAgent ?? null);
    if (prefill === null || !textStartOpensComposer(ua, smsNumber)) return;
    event.preventDefault();
    const fromUrl =
      typeof window === 'undefined'
        ? null
        : parsePortalSourceCode(new URLSearchParams(window.location.search).get('s') ?? undefined);
    let distinctId: string | null = null;
    try {
      const { default: posthog } = await import('posthog-js');
      distinctId = posthog.get_distinct_id();
    } catch {
      distinctId = null;
    }
    const next = await mintedTextStartHref({
      ua,
      smsNumber,
      prefill,
      source: fromUrl ?? source,
      distinctId,
    });
    window.location.assign(next);
  }

  const minting = textStart && prefill !== null;

  return (
    <a
      href={href}
      className={className}
      onClick={minting ? (event) => void openWithToken(event) : onClick}
    >
      {children}
    </a>
  );
}
