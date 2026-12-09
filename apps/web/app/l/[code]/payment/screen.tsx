'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { POSTHOG_MASK_INPUT_SELECTOR } from '~/lib/analytics/posthog-provider';
import { SPENT_LINK_LINE } from '~/lib/signup/login-link/page-copy';
import { phoneLiveViewSrc, previewStandInSrc } from '../live-frame';
import { PhoneLiveStage } from '../phone-live';
import {
  type PaymentHandoffView,
  calendarEventPath,
  loadPaymentState,
  openPaymentLive,
  postPaymentAnswer,
  postPaymentView,
  withFallbackHost,
} from './client';
import { PAYMENT_COPY } from './copy';
import styles from './screen.module.css';

const POLL_MS = 4_000;

function Check() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.2 6.4 11.2 12.5 4.8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Clock() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.25" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M8 5.2V8l2 1.4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Block() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
    </svg>
  );
}

function Status({
  tone,
  label,
  glyph,
}: {
  tone: 'paid' | 'waiting' | 'stopped';
  label: string;
  glyph: ReactNode;
}) {
  return (
    <p className={styles.status}>
      <span className={`${styles.glyph} ${styles[tone]}`}>{glyph}</span>
      <span>{label}</span>
    </p>
  );
}

function Terminal({
  tone,
  glyph,
  heading,
  lines,
  smsHref,
}: {
  tone: 'waiting' | 'stopped';
  glyph: ReactNode;
  heading: string;
  lines: string[];
  smsHref: string | null;
}) {
  return (
    <Shell>
      <div className={styles.intro}>
        <span className={`${styles.glyph} ${styles[tone]}`} aria-hidden="true">
          {glyph}
        </span>
        <h1>{heading}</h1>
      </div>
      {lines.map((line) => (
        <p className={styles.note} key={line}>
          {line}
        </p>
      ))}
      {smsHref ? (
        <div className={styles.actions}>
          <TextHale href={smsHref} primary />
        </div>
      ) : null}
    </Shell>
  );
}

function Brand() {
  return (
    <div className={styles.brand}>
      <img className={styles.logo} src="/connect/hale-logo.jpeg" alt="" width={28} height={28} />
      <p className={styles.wordmark}>{PAYMENT_COPY.wordmark}</p>
    </div>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <main className={`${POSTHOG_MASK_INPUT_SELECTOR} ${styles.stage}`} data-hale-pii="">
      <div className={styles.sheet}>
        <Brand />
        {children}
      </div>
    </main>
  );
}

function Facts({ view }: { view: PaymentHandoffView }) {
  const rows: Array<readonly [string, string]> = [];
  if (view.child) rows.push([PAYMENT_COPY.child, view.child]);
  if (view.provider) rows.push([PAYMENT_COPY.provider, view.provider]);
  if (view.price) rows.push([PAYMENT_COPY.price, view.price]);
  if (rows.length === 0) return null;
  return (
    <div className={styles.card}>
      <dl className={styles.facts}>
        {rows.map(([label, value]) => (
          <div className={styles.fact} key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function TextHale({ href, primary }: { href: string; primary: boolean }) {
  return (
    <a className={primary ? 'btn-primary' : 'btn-secondary'} href={href}>
      {PAYMENT_COPY.textHale}
    </a>
  );
}

/**
 * One state of the payment page. The live view is not rendered here: the
 * parent pays inside the provider page, and this screen never asks for a card
 * (hard rule #1).
 */
export function PaymentStateView({
  view,
  smsHref,
  busy,
  error,
  onStart,
}: {
  view: PaymentHandoffView;
  smsHref: string | null;
  busy: boolean;
  error: string | null;
  onStart: () => void;
}) {
  const calendar = view.state === 'paid' ? calendarEventPath(view.calendarToken) : null;
  const title = view.program ?? PAYMENT_COPY.headingFallback;

  if (view.state === 'expired') {
    return (
      <Terminal
        tone="waiting"
        glyph={<Clock />}
        heading={PAYMENT_COPY.expiredHeading}
        lines={[
          ...(view.program ? [view.program] : []),
          PAYMENT_COPY.expiredLine,
          PAYMENT_COPY.expiredNext,
        ]}
        smsHref={smsHref}
      />
    );
  }

  if (view.state === 'full') {
    return (
      <Terminal
        tone="waiting"
        glyph={<Block />}
        heading={PAYMENT_COPY.fullHeading}
        lines={[PAYMENT_COPY.fullLine(view.program), PAYMENT_COPY.fullNext]}
        smsHref={smsHref}
      />
    );
  }

  if (view.state === 'failed') {
    return (
      <Terminal
        tone="stopped"
        glyph={<Block />}
        heading={PAYMENT_COPY.failedHeading}
        lines={[
          ...(view.program ? [view.program] : []),
          PAYMENT_COPY.failedLine,
          PAYMENT_COPY.failedNext,
        ]}
        smsHref={smsHref}
      />
    );
  }

  if (view.state === 'paid') {
    return (
      <Shell>
        <Status tone="paid" label={PAYMENT_COPY.paidLabel} glyph={<Check />} />
        <div className={styles.intro}>
          <h1>{title}</h1>
        </div>
        <p className={styles.note}>{PAYMENT_COPY.paidLine}</p>
        <Facts view={view} />
        <div className={styles.actions}>
          {calendar ? (
            <a className="btn-primary" href={calendar}>
              {PAYMENT_COPY.addToCalendar}
            </a>
          ) : null}
          {smsHref ? <TextHale href={smsHref} primary={!calendar} /> : null}
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className={styles.intro}>
        <p className="eyebrow">{PAYMENT_COPY.eyebrow}</p>
        <h1>{title}</h1>
      </div>
      <Facts view={view} />
      {view.providerHost ? (
        <p className={styles.note}>{PAYMENT_COPY.paysOn(view.providerHost)}</p>
      ) : null}
      <div className={styles.actions}>
        {error ? (
          <p role="alert" className={styles.alert}>
            {error}
          </p>
        ) : null}
        <button type="button" className="btn-primary" onClick={onStart} disabled={busy}>
          {busy
            ? PAYMENT_COPY.opening
            : view.provider
              ? PAYMENT_COPY.pay(view.provider)
              : PAYMENT_COPY.continue}
        </button>
      </div>
    </Shell>
  );
}

export function PaymentMessage({
  heading,
  line,
  smsHref,
}: {
  heading: string;
  line: string | null;
  smsHref: string | null;
}) {
  return (
    <Shell>
      <h1>{heading}</h1>
      {line ? <p className={styles.note}>{line}</p> : null}
      {smsHref ? (
        <div className={styles.actions}>
          <TextHale href={smsHref} primary />
        </div>
      ) : null}
    </Shell>
  );
}

function payingCopy(view: PaymentHandoffView): string {
  return PAYMENT_COPY.helpLine(view.provider ?? view.providerHost ?? 'provider');
}

/**
 * The /l payment page. Details arrive from GET /state after the first paint,
 * so a link preview does not receive the child's name or the live view.
 */
export function PaymentHandoff({
  code,
  smsHref,
  fallbackHost,
  initial,
  preview = false,
  liveSrc = null,
}: {
  code: string;
  smsHref: string | null;
  fallbackHost: string | null;
  initial: PaymentHandoffView | null;
  preview?: boolean;
  liveSrc?: string | null;
}) {
  const [view, setView] = useState<PaymentHandoffView | null>(initial);
  const [src, setSrc] = useState<string | null>(liveSrc);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(false);
  const [reload, setReload] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const seen = useRef(initial !== null);
  const state = view?.state;

  useEffect(() => {
    if (preview) return;
    if (state && state !== 'ready' && state !== 'paying') return;
    let cancel = false;
    const pull = async () => {
      // `reload` is the retry key. Reading it ties this effect to the next tap.
      if (reload < 0 || cancel) return;
      const loaded = await loadPaymentState(code);
      if (cancel) return;
      if (!loaded.ok) {
        if (loaded.reason === 'gone') setGone(true);
        else if (!seen.current) setError(PAYMENT_COPY.openError);
        return;
      }
      seen.current = true;
      setError(null);
      const next = withFallbackHost(loaded.view, fallbackHost);
      setView(next);
      if (next.state !== 'paying') {
        setSrc(null);
        setLeft(false);
      }
    };
    void pull();
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void pull();
    }, POLL_MS);
    return () => {
      cancel = true;
      window.clearInterval(id);
    };
  }, [code, preview, fallbackHost, state, reload]);

  useEffect(() => {
    if (preview || !state) return;
    void postPaymentView(code, state);
  }, [preview, code, state]);

  useEffect(() => {
    if (preview || left || state !== 'paying' || src) return;
    let cancel = false;
    void (async () => {
      // `liveAttempt` is the retry key for a live view that did not open.
      if (liveAttempt < 0) return;
      const opened = await openPaymentLive(code);
      if (cancel) return;
      if (!opened.ok) {
        if (opened.reason === 'gone') setGone(true);
        else setError(PAYMENT_COPY.openError);
        return;
      }
      const next = phoneLiveViewSrc(opened.url);
      if (!next) setError(PAYMENT_COPY.openError);
      else setSrc(next);
    })();
    return () => {
      cancel = true;
    };
  }, [preview, left, state, src, code, liveAttempt]);

  const start = async () => {
    if (!view) return;
    setBusy(true);
    setError(null);
    if (preview) {
      setView({ ...view, state: 'paying' });
      setSrc(previewStandInSrc());
      setBusy(false);
      return;
    }
    const answered = await postPaymentAnswer(code, 'start');
    if (!answered.ok) {
      setBusy(false);
      if (answered.reason === 'gone') setGone(true);
      else setError(PAYMENT_COPY.openError);
      return;
    }
    setView(withFallbackHost(answered.view, fallbackHost));
    const opened = await openPaymentLive(code);
    setBusy(false);
    if (!opened.ok) {
      if (opened.reason === 'gone') setGone(true);
      else setError(PAYMENT_COPY.openError);
      return;
    }
    const next = phoneLiveViewSrc(opened.url);
    if (!next) setError(PAYMENT_COPY.openError);
    else setSrc(next);
  };

  const leave = async () => {
    if (preview) {
      setLeft(true);
      setSrc(null);
      return;
    }
    const answered = await postPaymentAnswer(code, 'leave');
    if (!answered.ok) {
      if (answered.reason === 'gone') setGone(true);
      else setError(PAYMENT_COPY.openError);
      return;
    }
    const next = withFallbackHost(answered.view, fallbackHost);
    setView(next);
    setSrc(null);
    if (next.state === 'paying') setLeft(true);
  };

  if (gone) {
    return <PaymentMessage heading={SPENT_LINK_LINE} line={null} smsHref={smsHref} />;
  }
  if (left) {
    return (
      <PaymentMessage
        heading={PAYMENT_COPY.leftHeading}
        line={PAYMENT_COPY.leftLine}
        smsHref={smsHref}
      />
    );
  }
  if (!view) {
    return (
      <Shell>
        <h1>{PAYMENT_COPY.headingFallback}</h1>
        <p className={styles.note}>{error ?? PAYMENT_COPY.opening}</p>
        {error ? (
          <div className={styles.actions}>
            <button type="button" className="btn-primary" onClick={() => setReload((n) => n + 1)}>
              {PAYMENT_COPY.retry}
            </button>
          </div>
        ) : null}
      </Shell>
    );
  }
  if (view.state === 'paying' && src) {
    return (
      <PhoneLiveStage
        src={src}
        host={view.providerHost ?? view.provider ?? 'payment'}
        title={PAYMENT_COPY.frameTitle(view.provider ?? view.program ?? 'Payment')}
        helpLabel={PAYMENT_COPY.help}
        help={payingCopy(view)}
        exitLabel={PAYMENT_COPY.leave}
        onExit={() => void leave()}
        exiting={false}
        error={error}
        confirmExit
        exitTitle={PAYMENT_COPY.leaveTitle}
        exitLine={PAYMENT_COPY.leaveLine}
        stayLabel={PAYMENT_COPY.stay}
        helpTitle={PAYMENT_COPY.helpTitle}
        closeLabel={PAYMENT_COPY.close}
        allowPreviewSrc={preview}
      />
    );
  }
  if (view.state === 'paying') {
    return (
      <Shell>
        <h1>{view.program ?? PAYMENT_COPY.headingFallback}</h1>
        <p className={styles.note}>{error ?? PAYMENT_COPY.opening}</p>
        {error ? (
          <div className={styles.actions}>
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setError(null);
                setLiveAttempt((n) => n + 1);
              }}
            >
              {PAYMENT_COPY.retry}
            </button>
          </div>
        ) : null}
      </Shell>
    );
  }
  return (
    <PaymentStateView
      view={view}
      smsHref={smsHref}
      busy={busy}
      error={error}
      onStart={() => void start()}
    />
  );
}
