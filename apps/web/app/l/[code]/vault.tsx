'use client';

import { type CSSProperties, useState } from 'react';
import {
  LOGIN_HEADING_NAME_ONE_LINE,
  LOGIN_PAGE_COPY,
  SPENT_LINK_LINE,
} from '~/lib/signup/login-link/page-copy';
import { LoginLinkFrame, PaymentMessage, SavedLinkFrame } from './payment/screen';
import styles from './payment/screen.module.css';

interface VaultProps {
  code: string;
  host: string;
  /** Organization name when Hale knows one. Otherwise the heading is the host. */
  providerName: string | null;
  purpose: string | null;
  retentionDays: number;
  smsHref: string | null;
}

/** The JSON the save route already accepts. A blank or absent key is null. */
export function loginSaveBody(data: FormData): {
  username: string;
  password: string;
  totpSeed: string | null;
} {
  return {
    username: String(data.get('username') ?? ''),
    password: String(data.get('password') ?? ''),
    totpSeed: String(data.get('totpSeed') ?? '') || null,
  };
}

export type SaveOutcome = 'saved' | 'gone' | 'fix_totp' | 'fix_form' | 'retry';

/**
 * How the page reads a save. Only a spent or unknown link (404) is gone: a 400 is a
 * field to fix and a failed request is worth another try, and neither consumed the link.
 * `status` is null when the request never got an answer.
 */
export function saveOutcome(status: number | null, error: unknown): SaveOutcome {
  if (status !== null && status >= 200 && status < 300) return 'saved';
  if (status === 404) return 'gone';
  if (status === 400) return error === 'totp' ? 'fix_totp' : 'fix_form';
  return 'retry';
}

async function saveLogin(code: string, data: FormData): Promise<SaveOutcome> {
  let response: Response;
  try {
    response = await fetch(`/api/signup/l/${encodeURIComponent(code)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(loginSaveBody(data)),
    });
  } catch {
    return saveOutcome(null, undefined);
  }
  const body: unknown = await response.json().catch(() => null);
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  return saveOutcome(response.status, error);
}

const errorText: CSSProperties = {
  margin: 0,
  color: '#a83a28',
  fontSize: 13,
  textAlign: 'left',
};

/** A long host or organization name wraps inside the phone column. It never clips. */
const wrapping: CSSProperties = {
  overflowWrap: 'anywhere',
  wordBreak: 'break-word',
  maxWidth: '100%',
};

const textLink: CSSProperties = {
  background: 'none',
  border: 0,
  padding: 0,
  color: 'inherit',
  opacity: 0.75,
  font: 'inherit',
  fontSize: 13,
  textAlign: 'left',
  textDecoration: 'underline',
  cursor: 'pointer',
};

export function ProviderLoginVault({
  code,
  host,
  providerName,
  purpose,
  retentionDays,
  smsHref,
}: VaultProps) {
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);
  const showTotp = totpOpen || outcome === 'fix_totp';
  const site = providerName ?? host;

  if (outcome === 'saved') return <SavedScreen site={site} smsHref={smsHref} />;
  if (outcome === 'gone') return <GoneScreen />;

  const formError =
    outcome === 'fix_form'
      ? LOGIN_PAGE_COPY.formError
      : outcome === 'retry'
        ? LOGIN_PAGE_COPY.retryError
        : null;

  const heading = providerName
    ? LOGIN_PAGE_COPY.heading(providerName)
    : LOGIN_PAGE_COPY.fallbackHeading(host);
  const shortName = providerName !== null && providerName.length <= LOGIN_HEADING_NAME_ONE_LINE;
  const headingStyle: CSSProperties = shortName
    ? {
        display: 'block',
        maxWidth: '100%',
        textWrap: 'balance',
        overflowWrap: 'normal',
        wordBreak: 'normal',
      }
    : { ...wrapping, display: 'block', textWrap: 'balance' };

  return (
    <LoginLinkFrame
      heading={<span style={headingStyle}>{heading}</span>}
      line={purpose ? <span style={wrapping}>{purpose}</span> : null}
    >
      <form
        className={styles.loginForm}
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setOutcome(await saveLogin(code, new FormData(event.currentTarget)));
          setBusy(false);
        }}
      >
        <label className={styles.loginField}>
          {LOGIN_PAGE_COPY.username}
          <input name="username" autoComplete="username" required className={styles.loginInput} />
        </label>
        <label className={styles.loginField}>
          {LOGIN_PAGE_COPY.password}
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            className={styles.loginInput}
          />
        </label>
        {showTotp ? (
          <label className={styles.loginField}>
            {LOGIN_PAGE_COPY.totp}
            <input
              name="totpSeed"
              autoComplete="one-time-code"
              aria-invalid={outcome === 'fix_totp'}
              aria-describedby={outcome === 'fix_totp' ? 'totp-error' : undefined}
              className={styles.loginInput}
            />
            {outcome === 'fix_totp' ? (
              <span id="totp-error" role="alert" style={errorText}>
                {LOGIN_PAGE_COPY.totpError}
              </span>
            ) : null}
          </label>
        ) : (
          <button type="button" style={textLink} onClick={() => setTotpOpen(true)}>
            {LOGIN_PAGE_COPY.totpPrompt}
          </button>
        )}
        {formError ? (
          <p role="alert" style={errorText}>
            {formError}
          </p>
        ) : null}
        <button type="submit" disabled={busy} className={styles.pay}>
          {LOGIN_PAGE_COPY.save}
        </button>
      </form>
      <p style={{ ...wrapping, fontSize: 14, opacity: 0.75, maxWidth: '100%' }}>
        {LOGIN_PAGE_COPY.lockLine(host, retentionDays)}
      </p>
    </LoginLinkFrame>
  );
}

export function SavedScreen({ site, smsHref }: { site: string; smsHref: string | null }) {
  return (
    <SavedLinkFrame
      heading={<span style={wrapping}>{LOGIN_PAGE_COPY.savedHeading}</span>}
      line={<span style={wrapping}>{LOGIN_PAGE_COPY.savedLine(site)}</span>}
      smsHref={smsHref}
      actionLabel={LOGIN_PAGE_COPY.backToHale}
    />
  );
}

export function GoneScreen({ smsHref = null }: { smsHref?: string | null }) {
  return <PaymentMessage heading={SPENT_LINK_LINE} line={null} smsHref={smsHref} room />;
}
