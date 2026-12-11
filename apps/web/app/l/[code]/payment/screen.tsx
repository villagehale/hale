'use client';

import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { POSTHOG_MASK_INPUT_SELECTOR } from '~/lib/analytics/posthog-provider';
import { SPENT_LINK_LINE } from '~/lib/signup/login-link/page-copy';
import { HaleLockup } from '../../lockup';
import { phoneLiveViewSrc, previewStandInSrc } from '../live-frame';
import { LiveFrame } from '../phone-live';
import {
  type PaymentCalendarCard,
  type PaymentHandoffView,
  calendarEventPath,
  loadPaymentState,
  openPaymentLive,
  paySiteName,
  postPaymentAnswer,
  postPaymentView,
  sanitizePaymentView,
  withFallbackHost,
} from './client';
import { PAYMENT_COPY } from './copy';
import styles from './screen.module.css';

const POLL_MS = 4_000;
const RING_R = 39;
const RING_C = 2 * Math.PI * RING_R;
const HOLD_FALLBACK_SECONDS = 10 * 60;

function Check({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5 12.5l4.5 4.5L19 7.5"
        stroke="currentColor"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Arrow() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5 12h14M13 6l6 6-6 6"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Lock() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="4" y="10" width="16" height="11" rx="2" stroke="#17294a" strokeWidth="2.2" />
      <path d="M8 10V7a4 4 0 018 0v3" stroke="#17294a" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

function Bag() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 8h14l-1 13H6L5 8z" stroke="#17294a" strokeWidth="2.2" strokeLinejoin="round" />
      <path d="M9 8V6a3 3 0 016 0v2" stroke="#17294a" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

function Hourglass() {
  return (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 3h12M6 21h12M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9"
        stroke="#17294a"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Dots() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="5" cy="12" r="2.4" fill="#17294a" />
      <circle cx="12" cy="12" r="2.4" fill="#17294a" />
      <circle cx="19" cy="12" r="2.4" fill="#17294a" />
    </svg>
  );
}

function Waves() {
  const wave = (y: number) =>
    `M0 ${y} q 16.7 -5 33.3 0 q 16.7 5 33.3 0 q 16.7 -5 33.3 0 q 16.7 5 33.3 0 q 16.7 -5 33.3 0 q 16.7 5 33.3 0`;
  return (
    <svg className={styles.waves} viewBox="0 0 200 60" aria-hidden="true">
      {[12, 26, 40].map((y) => (
        <path
          key={y}
          d={wave(y)}
          fill="none"
          stroke="#17294a"
          strokeOpacity="0.18"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
      ))}
    </svg>
  );
}

function secondsOf(label: string): number | null {
  const match = /^(\d+):(\d{2})$/.exec(label);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatLeft(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

/** First paint uses the payload label. The clock starts after mount, so the server and client match. */
function useHoldClock(label: string, endsAt: string | null): string {
  const [text, setText] = useState(label);
  useEffect(() => {
    if (!endsAt) return;
    const ends = new Date(endsAt).getTime();
    if (Number.isNaN(ends)) return;
    const tick = () => setText(formatLeft(ends - Date.now()));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [endsAt]);
  return text;
}

function HoldRing({
  label,
  endsAt,
  totalSeconds,
}: {
  label: string;
  endsAt: string | null;
  totalSeconds: number;
}) {
  const text = useHoldClock(label, endsAt);
  const left = secondsOf(text) ?? 0;
  const fraction = Math.min(1, Math.max(0, left / totalSeconds));
  const dash = `${(fraction * RING_C).toFixed(1)} ${RING_C.toFixed(1)}`;
  return (
    <div className={styles.ring} aria-label={`${text} ${PAYMENT_COPY.left}`}>
      <svg width="86" height="86" viewBox="0 0 86 86" aria-hidden="true">
        <circle cx="43" cy="43" r={RING_R} fill="#fff" stroke="#f3dd7a" strokeWidth="8" />
        <circle
          cx="43"
          cy="43"
          r={RING_R}
          fill="none"
          stroke="#17294a"
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={dash}
        />
      </svg>
      <div className={styles.ringLabel}>
        <div className={styles.ringTime}>{text}</div>
        <div className={styles.ringLeft}>{PAYMENT_COPY.left}</div>
      </div>
    </div>
  );
}

function Brand() {
  return <HaleLockup />;
}

function Tracker({
  paid,
  current = 2,
  compact = false,
}: {
  paid: boolean;
  /** The yellow step while unpaid. Pay is 2, so an omitted step leaves the payment page as it is. */
  current?: number;
  compact?: boolean;
}) {
  const stepWidth = compact ? 64 : 70;
  const fraction = paid ? '1' : current === 2 ? '0.667' : (current / 3).toFixed(3);
  return (
    <div className={compact ? `${styles.tracker} ${styles.trackerCompact}` : styles.tracker}>
      <div className={styles.track} />
      <div
        className={styles.trackOn}
        style={{ width: `calc((100% - ${stepWidth}px) * ${fraction})` }}
      />
      {PAYMENT_COPY.steps.map((label, index) => {
        const done = paid || index < current;
        const now = !paid && index === current;
        const todo = !done && !now;
        return (
          <div className={styles.step} key={label}>
            <span className={`${styles.dot} ${now ? styles.now : ''} ${todo ? styles.todo : ''}`}>
              {done ? <Check /> : index + 1}
            </span>
            <span className={`${styles.stepLabel} ${todo ? styles.stepLabelTodo : ''}`}>
              {label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function Shell({
  paid,
  current,
  children,
}: {
  paid: boolean;
  current?: number;
  children: ReactNode;
}) {
  return (
    <main className={`${POSTHOG_MASK_INPUT_SELECTOR} ${styles.stage}`} data-hale-pii="">
      <div className={styles.pad}>
        <Brand />
        <Tracker paid={paid} current={current} />
      </div>
      {children}
    </main>
  );
}

function Plain({ children }: { children: ReactNode }) {
  return (
    <main className={`${POSTHOG_MASK_INPUT_SELECTOR} ${styles.stage}`} data-hale-pii="">
      <div className={styles.pad}>
        <Brand />
        {children}
      </div>
    </main>
  );
}

function shortLevel(level: string | null): string | null {
  if (!level) return null;
  const head = level.split('·')[0]?.trim();
  return head || null;
}

function Notch() {
  return (
    <>
      <span className={`${styles.notch} ${styles.notchLeft}`} />
      <span className={`${styles.notch} ${styles.notchRight}`} />
    </>
  );
}

function FactGrid({
  cells,
}: {
  cells: Array<{
    label: string;
    value: string;
    note?: string | null;
    money?: boolean;
    ruled?: boolean;
  }>;
}) {
  return (
    <div className={styles.grid}>
      {cells.map((cell) => (
        <div
          className={`${styles.cell} ${cell.ruled === false ? styles.cellOpen : ''}`}
          key={cell.label}
        >
          <div className={styles.cellLabel}>{cell.label}</div>
          <div className={cell.money ? styles.cellMoney : styles.cellValue}>{cell.value}</div>
          {cell.note ? <div className={styles.cellNote}>{cell.note}</div> : null}
        </div>
      ))}
    </div>
  );
}

function Bring({ items }: { items: string }) {
  return (
    <div className={styles.bring}>
      <Bag />
      <div>
        {PAYMENT_COPY.bring} <span>{items}</span>
      </div>
    </div>
  );
}

function CalendarPreview({
  card,
  href,
}: {
  card: PaymentCalendarCard;
  href: string | null;
}) {
  const body = (
    <>
      <div className={styles.calDate}>
        {card.weekday ? <div className={styles.calWeek}>{card.weekday}</div> : null}
        {card.day ? <div className={styles.calDay}>{card.day}</div> : null}
        {card.month ? <div className={styles.calMonth}>{card.month}</div> : null}
      </div>
      <div className={styles.calBody}>
        {card.title ? <div className={styles.calTitle}>{card.title}</div> : null}
        {card.detail ? <div className={styles.calDetail}>{card.detail}</div> : null}
        {card.repeats ? <div className={styles.calDetail}>{card.repeats}</div> : null}
      </div>
    </>
  );
  if (href) {
    return (
      <a className={styles.cal} href={href}>
        {body}
      </a>
    );
  }
  return <div className={styles.cal}>{body}</div>;
}

function NavyButton({
  href,
  onClick,
  disabled,
  children,
}: {
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  if (href) {
    return (
      <a className={styles.pay} href={href}>
        {children}
      </a>
    );
  }
  return (
    <button type="button" className={styles.pay} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

function payLabel(view: PaymentHandoffView): string {
  const site = paySiteName(view.provider);
  if (site && view.price) return PAYMENT_COPY.pay(view.price, site);
  if (site) return PAYMENT_COPY.payNoPrice(site);
  return PAYMENT_COPY.continue;
}

function ReadyTicket({ view }: { view: PaymentHandoffView }) {
  const cells = [
    view.when ? { label: PAYMENT_COPY.when, value: view.when } : null,
    view.dates ? { label: PAYMENT_COPY.dates, value: view.dates, note: view.datesNote } : null,
    view.where ? { label: PAYMENT_COPY.where, value: view.where, note: view.whereNote } : null,
    view.price ? { label: PAYMENT_COPY.total, value: view.price, money: true } : null,
  ].filter((cell) => cell !== null);
  return (
    <div className={styles.ticket}>
      <div className={styles.ticketTop}>
        <Waves />
        <div className={styles.kickerRow}>
          <span className={styles.kicker}>
            {view.child ? PAYMENT_COPY.heldFor(view.child) : PAYMENT_COPY.wordmark}
          </span>
          {view.provider ? <span className={styles.kicker}>{view.provider}</span> : null}
        </div>
        <div className={styles.headlineRow}>
          <div>
            <h1 className={styles.headline}>{view.program ?? PAYMENT_COPY.wordmark}</h1>
            {view.level ? <p className={styles.sub}>{view.level}</p> : null}
          </div>
          <HoldRing
            label={view.remainingLabel ?? '0:00'}
            endsAt={view.holdEndsAt}
            totalSeconds={view.holdSeconds ?? HOLD_FALLBACK_SECONDS}
          />
        </div>
        <Notch />
      </div>
      <div className={styles.facts}>
        {cells.length > 0 ? <FactGrid cells={cells} /> : null}
        {view.bring ? <Bring items={view.bring} /> : null}
      </div>
    </div>
  );
}

function PaidTicket({ view }: { view: PaymentHandoffView }) {
  const level = shortLevel(view.level);
  const sub = [view.child, view.program, level].filter(Boolean).join(' · ');
  const cells = [
    view.confirmation
      ? { label: PAYMENT_COPY.confirmation, value: view.confirmation, money: true }
      : null,
    view.price ? { label: PAYMENT_COPY.paid, value: view.price, money: true } : null,
    view.firstClass
      ? {
          label: PAYMENT_COPY.firstClass,
          value: view.firstClass,
          note: view.firstClassNote,
          ruled: false,
        }
      : null,
    view.where
      ? {
          label: PAYMENT_COPY.where,
          value: view.where,
          note: view.whereNote,
          ruled: false,
        }
      : null,
  ].filter((cell) => cell !== null);
  return (
    <div className={styles.ticket}>
      <div className={styles.ticketTop}>
        <Waves />
        <div className={styles.kickerRow}>
          <span className={styles.kicker}>{PAYMENT_COPY.registered}</span>
          {view.provider ? <span className={styles.kicker}>{view.provider}</span> : null}
        </div>
        <div className={styles.headlineRow}>
          <div>
            <h1 className={styles.headline}>{PAYMENT_COPY.youreIn}</h1>
            {sub ? <p className={styles.sub}>{sub}</p> : null}
          </div>
          <div className={styles.badge}>
            <Check size={36} />
          </div>
        </div>
        <Notch />
      </div>
      <div className={styles.facts}>
        {cells.length > 0 ? <FactGrid cells={cells} /> : null}
        {view.bring ? <Bring items={view.bring} /> : null}
      </div>
    </div>
  );
}

function StoppedTicket({
  kicker,
  provider,
  headline,
  tight,
  room = false,
  sub,
  mark,
  cells,
}: {
  kicker: string;
  provider: string | null;
  headline: ReactNode;
  tight?: boolean;
  /** Extra yellow under a long headline, so it sits clear of the waves and the hourglass. */
  room?: boolean;
  sub: ReactNode;
  mark: ReactNode | null;
  cells: Array<{ label: string; value: string; note?: string | null; ruled?: boolean }>;
}) {
  const title = room
    ? `${styles.headline} ${styles.headlineRoom}`
    : tight
      ? `${styles.headline} ${styles.headlineTight}`
      : styles.headline;
  return (
    <div className={styles.ticket}>
      <div className={room ? `${styles.ticketTop} ${styles.ticketTopRoom}` : styles.ticketTop}>
        <Waves />
        {kicker || provider ? (
          <div className={styles.kickerRow}>
            {kicker ? <span className={styles.kicker}>{kicker}</span> : null}
            {provider ? <span className={styles.kicker}>{provider}</span> : null}
          </div>
        ) : null}
        <div className={styles.headlineRow}>
          <div>
            <h1 className={title}>{headline}</h1>
            {sub ? <p className={styles.sub}>{sub}</p> : null}
          </div>
          {mark ? <div className={styles.badge}>{mark}</div> : null}
        </div>
        <Notch />
      </div>
      {cells.length > 0 ? (
        <div className={styles.facts}>
          <FactGrid cells={cells.map((cell) => ({ ...cell, ruled: false }))} />
        </div>
      ) : null}
    </div>
  );
}

function classWhen(view: PaymentHandoffView) {
  const level = shortLevel(view.level);
  return [
    view.program ? { label: PAYMENT_COPY.classLabel, value: view.program, note: level } : null,
    view.when ? { label: PAYMENT_COPY.when, value: view.when, note: view.dates } : null,
  ].filter((cell) => cell !== null);
}

function classWhere(view: PaymentHandoffView) {
  return [
    view.program ? { label: PAYMENT_COPY.classLabel, value: view.program, note: view.when } : null,
    view.where ? { label: PAYMENT_COPY.where, value: view.where, note: view.whereNote } : null,
  ].filter((cell) => cell !== null);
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
  const paid = view.state === 'paid';
  const calendarHref = paid ? calendarEventPath(view.calendarToken) : null;
  const site = paySiteName(view.provider);
  const card: PaymentCalendarCard | null =
    view.calendar ??
    (calendarHref
      ? {
          weekday: null,
          day: null,
          month: null,
          title: PAYMENT_COPY.addToCalendar,
          detail: view.program,
          repeats: null,
        }
      : null);

  return (
    <Shell paid={paid}>
      {view.state === 'paid' ? <PaidTicket view={view} /> : null}
      {view.state === 'expired' ? (
        <StoppedTicket
          kicker={PAYMENT_COPY.holdEnded(view.endedLabel ?? view.heldUntil)}
          provider={view.provider}
          headline={
            <>
              The hold
              <br />
              ran out.
            </>
          }
          sub={view.tryLabel ? PAYMENT_COPY.grabbing(view.child) : PAYMENT_COPY.expiredClosed}
          mark={<Hourglass />}
          cells={classWhen(view)}
        />
      ) : null}
      {view.state === 'full' ? (
        <StoppedTicket
          kicker={PAYMENT_COPY.classFull}
          provider={view.provider}
          tight
          headline={
            <>
              That class
              <br />
              filled up.
            </>
          }
          sub={PAYMENT_COPY.notCharged}
          mark={null}
          cells={classWhere(view)}
        />
      ) : null}
      {view.state === 'failed' ? (
        <StoppedTicket
          kicker={PAYMENT_COPY.failedKicker}
          provider={view.provider}
          headline={PAYMENT_COPY.failedHeading}
          sub={PAYMENT_COPY.failedLine}
          mark={<Hourglass />}
          cells={classWhen(view)}
        />
      ) : null}
      {view.state === 'ready' ? <ReadyTicket view={view} /> : null}

      {card && (view.state === 'ready' || view.state === 'paid') ? (
        <div className={styles.pad}>
          <p className={styles.sectionLabel}>
            {paid ? PAYMENT_COPY.addedCalendar : PAYMENT_COPY.afterPay}
          </p>
          <CalendarPreview card={card} href={calendarHref} />
        </div>
      ) : null}

      <div className={`${styles.pad} ${styles.actions}`}>
        {error ? (
          <p role="alert" className={styles.alert}>
            {error}
          </p>
        ) : null}
        {view.state === 'ready' ? (
          <>
            <NavyButton onClick={onStart} disabled={busy}>
              {busy ? PAYMENT_COPY.opening : payLabel(view)}
              {busy ? null : <Arrow />}
            </NavyButton>
            <p className={styles.fine}>
              <Lock /> {site ? `${PAYMENT_COPY.checkout(site)} ` : null}
              <span className={styles.trust}>{PAYMENT_COPY.trust}</span>
            </p>
          </>
        ) : null}
        {view.state === 'paid' && smsHref ? (
          <NavyButton href={smsHref}>{PAYMENT_COPY.backToTexts}</NavyButton>
        ) : null}
        {view.state === 'expired' && view.tryLabel ? (
          <>
            <div className={styles.progress}>
              <div className={styles.progressRow}>
                <span className={styles.mini}>
                  <Check />
                </span>
                {PAYMENT_COPY.holdEndedStep}
                {view.endedLabel ? (
                  <span className={styles.progressTime}>{view.endedLabel}</span>
                ) : null}
              </div>
              <div className={styles.progressRow}>
                <span className={`${styles.mini} ${styles.miniNow}`}>
                  <Dots />
                </span>
                {PAYMENT_COPY.gettingAgain(view.program ?? 'it')}
              </div>
              <div className={`${styles.progressRow} ${styles.progressMuted}`}>
                <span className={`${styles.mini} ${styles.miniTodo}`} />
                {PAYMENT_COPY.textingLink}
              </div>
            </div>
            <p className={styles.fine}>{PAYMENT_COPY.updatesItself}</p>
            <div className={styles.pillWrap}>
              <span className={styles.pill}>{view.tryLabel}</span>
            </div>
          </>
        ) : null}
        {view.state === 'expired' && !view.tryLabel && smsHref ? (
          <NavyButton href={smsHref}>{PAYMENT_COPY.textHale}</NavyButton>
        ) : null}
        {view.state === 'full' && smsHref ? (
          <>
            <NavyButton href={smsHref}>
              {PAYMENT_COPY.waitlist} <Arrow />
            </NavyButton>
            {site ? <p className={styles.fine}>{PAYMENT_COPY.waitlistFine(site)}</p> : null}
          </>
        ) : null}
        {view.state === 'full' && view.options && view.options.length > 0 ? (
          <>
            <p className={styles.sectionLabel}>{PAYMENT_COPY.orRoom}</p>
            {view.options.map((option) => (
              <div className={styles.option} key={option.title}>
                <div>
                  <div className={styles.optionTitle}>{option.title}</div>
                  <div className={styles.optionDetail}>{option.detail}</div>
                </div>
                {smsHref ? (
                  <a className={styles.optionPill} href={smsHref}>
                    {PAYMENT_COPY.holdThis}
                  </a>
                ) : (
                  <span className={styles.optionPill}>{PAYMENT_COPY.holdThis}</span>
                )}
              </div>
            ))}
          </>
        ) : null}
        {view.state === 'failed' && smsHref ? (
          <NavyButton href={smsHref}>{PAYMENT_COPY.textHale}</NavyButton>
        ) : null}
      </div>
    </Shell>
  );
}

export function PaymentMessage({
  heading,
  line,
  smsHref,
  button = PAYMENT_COPY.textHale,
  mark,
  room = false,
}: {
  heading: ReactNode;
  line: ReactNode;
  smsHref: string | null;
  button?: string | null;
  mark?: ReactNode | null;
  /** A long headline needs the waves to sit below the type. Payment tickets stay as they are. */
  room?: boolean;
}) {
  return (
    <Shell paid={false}>
      <StoppedTicket
        kicker=""
        provider={null}
        headline={heading}
        room={room}
        sub={line}
        mark={mark === undefined ? <Hourglass /> : mark}
        cells={[]}
      />
      <SmsButton href={smsHref} label={button} />
    </Shell>
  );
}

/** The sms: control shared by "Text Hale" and "Back to Hale". No second link is built here. */
function SmsButton({ href, label }: { href: string | null; label: string | null }) {
  if (!href || !label) return null;
  return (
    <div className={`${styles.pad} ${styles.actions}`}>
      <NavyButton href={href}>{label}</NavyButton>
    </div>
  );
}

function payingCopy(view: PaymentHandoffView): string {
  return PAYMENT_COPY.helpLine(view.provider ?? view.providerHost ?? 'provider');
}

function HoldPill({ label, endsAt }: { label: string; endsAt: string | null }) {
  const text = useHoldClock(label, endsAt);
  return (
    <span className={styles.countPill} aria-label={`${text} ${PAYMENT_COPY.left}`}>
      {text} {PAYMENT_COPY.left}
    </span>
  );
}

/**
 * Paying chrome for the payment page. The live frame stays full width.
 * The takeover page keeps PhoneLiveStage's own bar.
 */
function PayingChrome({
  view,
  src,
  preview,
  error,
  onLeave,
}: {
  view: PaymentHandoffView;
  src: string;
  preview: boolean;
  error: string | null;
  onLeave: () => void;
}) {
  const [sheet, setSheet] = useState<'help' | 'exit' | null>(null);
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const host = view.providerHost ?? view.provider ?? 'payment';
  const title = [view.program, view.child].filter(Boolean).join(' · ');

  useEffect(() => {
    if (!sheet) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheet(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sheet]);

  return (
    <main className={`${POSTHOG_MASK_INPUT_SELECTOR} ${styles.paying}`} data-hale-pii="">
      <h1 className={styles.srOnly}>
        {PAYMENT_COPY.frameTitle(view.provider ?? view.program ?? 'Payment')}
      </h1>
      <div className={styles.payingTop}>
        <Brand />
        <Tracker paid={false} compact />
        <div className={styles.strip}>
          {title ? <div className={styles.stripTitle}>{title}</div> : null}
          {view.price ? <div className={styles.stripPrice}>{view.price}</div> : null}
          {view.remainingLabel || view.holdEndsAt ? (
            <HoldPill label={view.remainingLabel ?? '0:00'} endsAt={view.holdEndsAt} />
          ) : null}
        </div>
      </div>
      {error ? (
        <p role="alert" className={styles.payingAlert}>
          {error}
        </p>
      ) : null}
      <div className={styles.payingFrame}>
        <LiveFrame liveUrl={src} host={host} phoneViewport allowPreviewSrc={preview} />
      </div>
      <footer className={styles.payingBar}>
        <button type="button" className={styles.helpLink} onClick={() => setSheet('help')}>
          {PAYMENT_COPY.needHelp}
        </button>
        <button type="button" className={styles.done} onClick={() => setSheet('exit')}>
          {PAYMENT_COPY.imDone}
        </button>
      </footer>
      {sheet ? (
        <div className={styles.scrim}>
          <dialog
            open
            className={styles.sheet}
            style={{ boxShadow: 'none' }}
            aria-labelledby={titleId}
          >
            <h2 id={titleId}>
              {sheet === 'exit' ? PAYMENT_COPY.leaveTitle : PAYMENT_COPY.helpTitle}
            </h2>
            <p>{sheet === 'exit' ? PAYMENT_COPY.leaveLine : payingCopy(view)}</p>
            <div className={styles.sheetActions}>
              {sheet === 'exit' ? (
                <button type="button" className={styles.sheetLeave} onClick={onLeave}>
                  {PAYMENT_COPY.leave}
                </button>
              ) : null}
              <button
                ref={closeRef}
                type="button"
                className={styles.sheetStay}
                onClick={() => setSheet(null)}
              >
                {sheet === 'exit' ? PAYMENT_COPY.stay : PAYMENT_COPY.close}
              </button>
            </div>
          </dialog>
        </div>
      ) : null}
    </main>
  );
}

/**
 * Login and saved pages share this header with the payment and expired screens:
 * the honu lockup and the Found, Filled, Pay, Calendar stepper.
 */
export function LoginLinkFrame({
  heading,
  line,
  children,
}: {
  heading: ReactNode;
  line: ReactNode | null;
  children: ReactNode;
}) {
  return (
    <Shell paid={false} current={1}>
      <StoppedTicket
        kicker=""
        provider={null}
        headline={heading}
        room
        sub={line}
        mark={null}
        cells={[]}
      />
      <div className={`${styles.pad} ${styles.loginBody}`}>{children}</div>
    </Shell>
  );
}

/** Saved confirmation on the same light page as the login and the expired link. */
export function SavedLinkFrame({
  heading,
  line,
  smsHref,
  actionLabel,
}: {
  heading: ReactNode;
  line: ReactNode;
  smsHref: string | null;
  actionLabel: string;
}) {
  return (
    <Shell paid={false} current={1}>
      <div className={`${styles.pad} ${styles.saved}`}>
        <span className={styles.savedCheck} aria-hidden="true">
          ✓
        </span>
        <h1 className={`${styles.headline} ${styles.headlineRoom}`}>{heading}</h1>
        <p className={styles.savedLine}>{line}</p>
      </div>
      <SmsButton href={smsHref} label={actionLabel} />
    </Shell>
  );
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
  startLeft = false,
}: {
  code: string;
  smsHref: string | null;
  fallbackHost: string | null;
  initial: PaymentHandoffView | null;
  preview?: boolean;
  liveSrc?: string | null;
  /** Preview only. Paints the left-the-page ticket without a tap. */
  startLeft?: boolean;
}) {
  const [view, setView] = useState<PaymentHandoffView | null>(initial);
  const [src, setSrc] = useState<string | null>(liveSrc);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(startLeft);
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

  const face = view ? sanitizePaymentView(view) : null;

  if (gone) {
    return <PaymentMessage heading={SPENT_LINK_LINE} line={null} smsHref={smsHref} room />;
  }
  if (left) {
    return (
      <Shell paid={false}>
        <StoppedTicket
          kicker=""
          provider={face?.provider ?? null}
          headline={PAYMENT_COPY.leftHeading}
          tight
          sub={PAYMENT_COPY.leftLine}
          mark={<Hourglass />}
          cells={face ? classWhen(face) : []}
        />
        {smsHref ? (
          <div className={`${styles.pad} ${styles.actions}`}>
            <NavyButton href={smsHref}>{PAYMENT_COPY.textHale}</NavyButton>
          </div>
        ) : null}
      </Shell>
    );
  }
  if (!view) {
    return (
      <Plain>
        <p className={styles.note}>{error ?? PAYMENT_COPY.opening}</p>
        {error ? (
          <div className={styles.actions}>
            <NavyButton onClick={() => setReload((n) => n + 1)}>{PAYMENT_COPY.retry}</NavyButton>
          </div>
        ) : null}
      </Plain>
    );
  }
  if (!face) return null;
  if (face.state === 'paying' && src) {
    return (
      <PayingChrome
        view={face}
        src={src}
        preview={preview}
        error={error}
        onLeave={() => void leave()}
      />
    );
  }
  if (face.state === 'paying') {
    return (
      <Plain>
        <h1 className={styles.headline}>{face.program ?? PAYMENT_COPY.wordmark}</h1>
        <p className={styles.note}>{error ?? PAYMENT_COPY.opening}</p>
        {error ? (
          <div className={styles.actions}>
            <NavyButton
              onClick={() => {
                setError(null);
                setLiveAttempt((n) => n + 1);
              }}
            >
              {PAYMENT_COPY.retry}
            </NavyButton>
          </div>
        ) : null}
      </Plain>
    );
  }
  return (
    <PaymentStateView
      view={face}
      smsHref={smsHref}
      busy={busy}
      error={error}
      onStart={() => void start()}
    />
  );
}
