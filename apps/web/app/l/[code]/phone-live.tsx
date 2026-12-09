'use client';

import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';
import { POSTHOG_MASK_INPUT_SELECTOR } from '~/lib/analytics/posthog-provider';
import { TAKEOVER_PAGE_COPY } from '~/lib/signup/login-link/page-copy';
import { HaleLockup } from '../lockup';
import { PHONE_FRAME_ALLOW, liveFrameSrc } from './live-frame';
import styles from './phone-live.module.css';

/**
 * The flag-off frame, kept as it is today. The phone flag replaces it;
 * it does not restyle this one.
 */
const legacyFrame: CSSProperties = {
  width: 'min(1024px, 100%)',
  height: '70vh',
  border: '1px solid #333',
  borderRadius: 12,
  background: '#000',
};

export function LiveFrame({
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
  const src = liveFrameSrc(liveUrl, phoneViewport, allowPreviewSrc);
  if (!src) return null;
  return (
    <iframe
      src={src}
      title={TAKEOVER_PAGE_COPY.frameTitle(host)}
      className={phoneViewport ? styles.frame : undefined}
      style={phoneViewport ? undefined : legacyFrame}
      referrerPolicy="no-referrer"
      allow={phoneViewport ? PHONE_FRAME_ALLOW : 'autoplay'}
    />
  );
}

export function PhoneLiveStage({
  src,
  host,
  title,
  helpLabel,
  help,
  exitLabel,
  onExit,
  exiting,
  error,
  confirmExit,
  exitTitle,
  exitLine,
  stayLabel,
  helpTitle,
  closeLabel,
  allowPreviewSrc = false,
}: {
  src: string;
  host: string;
  title: string;
  helpLabel: string;
  help: string;
  exitLabel: string;
  onExit: () => void;
  exiting: boolean;
  error: string | null;
  confirmExit: boolean;
  exitTitle: string;
  exitLine: string;
  stayLabel: string;
  helpTitle: string;
  closeLabel: string;
  allowPreviewSrc?: boolean;
}) {
  const [sheet, setSheet] = useState<'help' | 'exit' | null>(null);
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!sheet) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheet(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sheet]);

  const exit = () => {
    if (confirmExit) {
      setSheet('exit');
      return;
    }
    onExit();
  };

  return (
    <main className={`${POSTHOG_MASK_INPUT_SELECTOR} ${styles.live}`}>
      <h1 className={styles.srOnly}>{title}</h1>
      <header className={styles.bar}>
        <button type="button" className={styles.barButton} onClick={() => setSheet('help')}>
          {helpLabel}
        </button>
        <HaleLockup />
        <button type="button" className={styles.barButton} onClick={exit} disabled={exiting}>
          {exitLabel}
        </button>
      </header>
      {error ? (
        <p role="alert" className={styles.alert}>
          {error}
        </p>
      ) : null}
      <LiveFrame liveUrl={src} host={host} phoneViewport allowPreviewSrc={allowPreviewSrc} />
      {sheet ? (
        <div className={`hale-modal-scrim ${styles.scrim}`}>
          <dialog
            open
            className={`hale-modal ${styles.sheet}`}
            style={{ boxShadow: 'none' }}
            aria-labelledby={titleId}
          >
            <h2 id={titleId}>{sheet === 'exit' ? exitTitle : helpTitle}</h2>
            <p>{sheet === 'exit' ? exitLine : help}</p>
            <div className={styles.sheetActions}>
              {sheet === 'exit' ? (
                <button type="button" className="btn-primary" onClick={onExit} disabled={exiting}>
                  {exitLabel}
                </button>
              ) : null}
              <button
                ref={closeRef}
                type="button"
                className="btn-secondary"
                onClick={() => setSheet(null)}
              >
                {sheet === 'exit' ? stayLabel : closeLabel}
              </button>
            </div>
          </dialog>
        </div>
      ) : null}
    </main>
  );
}
