'use client';

import { type CSSProperties, useState } from 'react';
import { POSTHOG_MASK_INPUT_SELECTOR } from '~/lib/analytics/posthog-provider';
import { TAKEOVER_PAGE_COPY } from '~/lib/signup/login-link/page-copy';
import { HaleLockup } from '../lockup';
import { PAYMENT_COPY, TAKEOVER_PHONE_HELP } from './payment/copy';
import { PaymentMessage } from './payment/screen';
import { LiveFrame, PhoneLiveStage } from './phone-live';
import { GoneScreen } from './vault';

interface TakeoverProps {
  code: string;
  host: string;
  /** The card's title, as the model wrote it in the parent's language. Null: the bare host. */
  title: string | null;
  description: string | null;
  smsHref: string | null;
  /** BROWSER_USE_PHONE_VIEWPORT. Off, the frame stays the desktop-sized one. */
  phoneViewport?: boolean;
  /**
   * Preview only. A real card never puts a live URL in the first HTML: the
   * parent taps, and the URL arrives from POST /live.
   */
  initialLiveUrl?: string | null;
  allowPreviewSrc?: boolean;
}

/**
 * How the page reads an answer. Only a spent, expired or unknown card (404) is gone; any
 * other failure is worth another tap, and none of them spent the card. `status` is null when
 * the request never got an answer.
 */
export type TakeoverAnswer = 'ok' | 'gone' | 'retry';

export function takeoverAnswer(status: number | null): TakeoverAnswer {
  if (status !== null && status >= 200 && status < 300) return 'ok';
  if (status === 404) return 'gone';
  return 'retry';
}

/**
 * VIL-718 · asks for the live view with a POST, so the browser link never sits in the page a
 * link preview fetches. The answer is the live view on Browser Use's own host, or nothing.
 */
async function openBrowser(code: string): Promise<{ answer: TakeoverAnswer; url: string | null }> {
  let response: Response;
  try {
    response = await fetch(`/api/signup/l/${encodeURIComponent(code)}/live`, {
      method: 'POST',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    return { answer: 'retry', url: null };
  }
  const answer = takeoverAnswer(response.status);
  if (answer !== 'ok') return { answer, url: null };
  const body: unknown = await response.json().catch(() => null);
  const url =
    body &&
    typeof body === 'object' &&
    'liveViewUrl' in body &&
    typeof body.liveViewUrl === 'string'
      ? body.liveViewUrl
      : null;
  return url ? { answer, url } : { answer: 'retry', url: null };
}

async function finish(code: string): Promise<TakeoverAnswer> {
  try {
    const response = await fetch(`/api/signup/l/${encodeURIComponent(code)}/done`, {
      method: 'POST',
      cache: 'no-store',
    });
    return takeoverAnswer(response.status);
  } catch {
    return 'retry';
  }
}

const page: CSSProperties = {
  minHeight: '100dvh',
  margin: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 16,
  background: '#fdfcfa',
  color: '#17294a',
  fontFamily: 'var(--font-body), system-ui, sans-serif',
  textAlign: 'center',
  padding: 24,
};

const heading: CSSProperties = { margin: 0, fontWeight: 600, color: 'inherit' };

const button: CSSProperties = {
  border: 0,
  borderRadius: 12,
  padding: '14px 18px',
  background: '#17294a',
  color: '#fff',
  fontWeight: 600,
  textDecoration: 'none',
  cursor: 'pointer',
};

const secondaryButton: CSSProperties = {
  ...button,
  background: 'transparent',
  color: '#17294a',
  border: '1px solid #17294a',
};

const errorText: CSSProperties = { margin: 0, color: '#8b3a3a', fontSize: 13 };

export function TakeoverScreen({
  code,
  host,
  title,
  description,
  smsHref,
  phoneViewport = false,
  initialLiveUrl = null,
  allowPreviewSrc = false,
}: TakeoverProps) {
  const [liveUrl, setLiveUrl] = useState<string | null>(initialLiveUrl);
  const [state, setState] = useState<'idle' | 'opening' | 'finishing' | 'done' | 'gone'>('idle');
  const [error, setError] = useState<string | null>(null);

  const open = async () => {
    setState('opening');
    setError(null);
    const opened = await openBrowser(code);
    if (opened.answer === 'gone') return setState('gone');
    if (!opened.url) {
      setError(TAKEOVER_PAGE_COPY.openError);
      return setState('idle');
    }
    setLiveUrl(opened.url);
    setState('idle');
  };

  const done = async () => {
    setState('finishing');
    setError(null);
    const answer = await finish(code);
    if (answer === 'ok') return setState('done');
    if (answer === 'gone') return setState('gone');
    setError(TAKEOVER_PAGE_COPY.doneError);
    setState('idle');
  };

  if (state === 'gone') return <GoneScreen />;
  if (state === 'done') return <TakeoverDoneScreen smsHref={smsHref} />;

  if (phoneViewport && liveUrl) {
    return (
      <PhoneLiveStage
        src={liveUrl}
        host={host}
        title={title ?? TAKEOVER_PAGE_COPY.frameTitle(host)}
        helpLabel={PAYMENT_COPY.help}
        help={TAKEOVER_PHONE_HELP(host)}
        exitLabel={TAKEOVER_PAGE_COPY.done}
        onExit={() => void done()}
        exiting={state === 'finishing'}
        error={error}
        confirmExit={false}
        exitTitle={TAKEOVER_PAGE_COPY.done}
        exitLine={TAKEOVER_PHONE_HELP(host)}
        stayLabel={PAYMENT_COPY.stay}
        helpTitle={PAYMENT_COPY.help}
        closeLabel={PAYMENT_COPY.close}
        allowPreviewSrc={allowPreviewSrc}
      />
    );
  }

  return (
    <main className={POSTHOG_MASK_INPUT_SELECTOR} style={page}>
      <HaleLockup />
      <h1 style={{ ...heading, fontSize: 26, maxWidth: 520 }}>{title ?? host}</h1>
      {description ? <p style={{ opacity: 0.7, margin: 0, maxWidth: 520 }}>{description}</p> : null}
      {liveUrl ? (
        <>
          <TakeoverFrame liveUrl={liveUrl} host={host} />
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
            <a href={liveUrl} target="_blank" rel="noreferrer noopener" style={secondaryButton}>
              {TAKEOVER_PAGE_COPY.fullScreen}
            </a>
            <button type="button" onClick={done} disabled={state === 'finishing'} style={button}>
              {TAKEOVER_PAGE_COPY.done}
            </button>
          </div>
        </>
      ) : (
        <button type="button" onClick={open} disabled={state === 'opening'} style={button}>
          {state === 'opening' ? TAKEOVER_PAGE_COPY.opening : TAKEOVER_PAGE_COPY.open(host)}
        </button>
      )}
      {error ? (
        <p role="alert" style={errorText}>
          {error}
        </p>
      ) : null}
    </main>
  );
}

/**
 * The live browser. `autoplay` is all it needs while the phone flag is off:
 * the vendor's frame gets no clipboard access. With the flag on, the source
 * gains `fit=1` and `ui=false` and the frame is allowed to offer payment and
 * a passkey. Clipboard stays off.
 */
export function TakeoverFrame({
  liveUrl,
  host,
  phoneViewport = false,
  allowPreviewSrc = false,
}: {
  liveUrl: string;
  host: string;
  phoneViewport?: boolean;
  allowPreviewSrc?: boolean;
}) {
  return (
    <LiveFrame
      liveUrl={liveUrl}
      host={host}
      phoneViewport={phoneViewport}
      allowPreviewSrc={allowPreviewSrc}
    />
  );
}

export function TakeoverDoneScreen({ smsHref }: { smsHref: string | null }) {
  return (
    <PaymentMessage
      heading={TAKEOVER_PAGE_COPY.doneHeading}
      line={TAKEOVER_PAGE_COPY.doneLine}
      smsHref={smsHref}
      button={TAKEOVER_PAGE_COPY.backToHale}
      mark={<span aria-hidden="true">✓</span>}
    />
  );
}
