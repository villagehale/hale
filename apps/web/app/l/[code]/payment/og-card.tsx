import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import type { ReactElement, ReactNode } from 'react';
import { type PaymentHandoffView, heldUntilText, paySiteName, sanitizePaymentView } from './client';
import { PAYMENT_COPY } from './copy';

const WIDTH = 1200;
const HEIGHT = 630;
const INK = '#17294A';
const YELLOW = '#FFE066';
const CREAM = '#FDFCFA';
const DIM = '#4E5D7A';
const LINE = '#E4E7EE';
const FAINT = '#8B95A9';
const CREAM_INK = '#F7F4EC';

/** The sentence under a preview image. A real /l document keeps the host as its title. */
export function paymentOgTitle(view: PaymentHandoffView): string {
  const face = sanitizePaymentView(view);
  if (face.state === 'paid' && face.program) return PAYMENT_COPY.ogConfirmedTitle(face.program);
  if (face.state === 'expired') return PAYMENT_COPY.ogExpiredTitle;
  if (face.state === 'full') return PAYMENT_COPY.ogFullTitle;
  if (face.state === 'failed') return PAYMENT_COPY.failedHeading;
  if (face.child && face.program && face.price) {
    return PAYMENT_COPY.ogPayTitle(face.child, face.program, face.price);
  }
  return face.providerHost ?? face.provider ?? 'Hale';
}

function file(...parts: string[]): Buffer | null {
  const candidates = [join(process.cwd(), ...parts), join(process.cwd(), 'apps/web', ...parts)];
  const found = candidates.find((path) => existsSync(path));
  return found ? readFileSync(found) : null;
}

function logoSrc(): string | null {
  const logo = file('public', 'connect', 'hale-logo.jpeg');
  return logo ? `data:image/jpeg;base64,${logo.toString('base64')}` : null;
}

function fonts(): { name: string; data: ArrayBuffer; weight: 400 | 600 | 700; style: 'normal' }[] {
  // next/og reads static TrueType. The instances live outside app/fonts/, which
  // holds only the variable faces the page registers.
  const body = file('app', 'l', 'og-fonts', 'figtree-700.ttf');
  const display = file('app', 'l', 'og-fonts', 'fraunces-600.ttf');
  const loaded: { name: string; data: ArrayBuffer; weight: 400 | 600 | 700; style: 'normal' }[] =
    [];
  const bytes = (buffer: Buffer) =>
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  if (body) {
    const data = bytes(body);
    loaded.push({ name: 'Figtree', data, weight: 400, style: 'normal' });
    loaded.push({ name: 'Figtree', data, weight: 600, style: 'normal' });
    loaded.push({ name: 'Figtree', data, weight: 700, style: 'normal' });
  }
  if (display) {
    loaded.push({ name: 'Fraunces', data: bytes(display), weight: 600, style: 'normal' });
  }
  return loaded;
}

function Check({ color = CREAM_INK }: { color?: string }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5 12.5l4.5 4.5L19 7.5"
        stroke={color}
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Arrow({ color }: { color: string }) {
  return (
    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5 12h14M13 6l6 6-6 6"
        stroke={color}
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Clock() {
  return (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke={INK} strokeWidth="2.2" />
      <path d="M12 7v5l3 2" stroke={INK} strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

function Hourglass() {
  return (
    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 3h12M6 21h12M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9"
        stroke={INK}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The mark in the status pill. Pay keeps the clock. A stopped hold gets the hourglass. */
export function PaymentOgPillIcon({ state }: { state: PaymentHandoffView['state'] }) {
  if (state === 'ready' || state === 'paying') return <Clock />;
  if (state === 'paid') return <Check color={INK} />;
  if (state === 'expired' || state === 'failed') return <Hourglass />;
  return null;
}

function step(label: string, mode: 'done' | 'now' | 'todo', number: string) {
  const todo = mode === 'todo';
  return (
    <div key={label} style={{ display: 'flex', alignItems: 'center' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div
          style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            border: `3px solid ${todo ? '#D5D9E2' : INK}`,
            background: mode === 'done' ? INK : mode === 'now' ? YELLOW : '#fff',
            color: todo ? FAINT : mode === 'now' ? INK : CREAM_INK,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 23,
            fontWeight: 700,
          }}
        >
          {mode === 'done' ? <Check /> : number}
        </div>
        <div
          style={{
            fontSize: 28,
            fontWeight: 700,
            color: todo ? FAINT : INK,
            fontFamily: 'Figtree',
          }}
        >
          {label}
        </div>
      </div>
    </div>
  );
}

function connector(todo: boolean) {
  return (
    <div
      style={{
        width: 28,
        height: 4,
        background: todo ? '#D5D9E2' : INK,
        margin: '0 8px',
      }}
    />
  );
}

function Steps({ paid }: { paid: boolean }) {
  const third = paid ? 'Paid' : 'Pay';
  return (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      {step('Found', 'done', '1')}
      {connector(false)}
      {step('Filled', 'done', '2')}
      {connector(false)}
      {step(third, paid ? 'done' : 'now', '3')}
      {connector(!paid)}
      {step('Calendar', paid ? 'done' : 'todo', '4')}
    </div>
  );
}

function Pill({ children, navy }: { children: ReactNode; navy?: boolean }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        border: `3px solid ${INK}`,
        borderRadius: 999,
        background: navy ? INK : navy === false ? YELLOW : '#fff',
        color: navy ? CREAM_INK : INK,
        fontSize: 30,
        fontWeight: 700,
        padding: '14px 34px',
        fontFamily: 'Figtree',
        marginLeft: 28,
        flexShrink: 0,
      }}
    >
      {children}
    </div>
  );
}

function cell(label: string, value: string, note: string | null, last: boolean) {
  return (
    <div
      key={label}
      style={{
        display: 'flex',
        flexDirection: 'column',
        padding: '12px 0',
        borderBottom: last ? '0' : `2px solid ${LINE}`,
      }}
    >
      <div style={{ fontSize: 21, fontWeight: 600, color: DIM, fontFamily: 'Figtree' }}>
        {label}
      </div>
      <div style={{ fontSize: 32, fontWeight: 700, marginTop: 2, fontFamily: 'Figtree' }}>
        {value}
      </div>
      {note ? (
        <div style={{ fontSize: 21, fontWeight: 500, color: DIM, fontFamily: 'Figtree' }}>
          {note}
        </div>
      ) : null}
    </div>
  );
}

function Card({ view, logo }: { view: PaymentHandoffView; logo: string | null }) {
  const paid = view.state === 'paid';
  const full = view.state === 'full';
  const expired = view.state === 'expired' || view.state === 'failed';
  const held = heldUntilText(view);
  const site = paySiteName(view.provider);
  const levelLine = [view.level, site ? view.provider : null].filter(Boolean).join(' · ');
  const kicker =
    view.state === 'paid'
      ? `REGISTERED${view.child ? ` · ${view.child}` : ''}`
      : view.state === 'full'
        ? [view.child, view.provider?.toUpperCase()].filter(Boolean).join(' · ')
        : view.child
          ? `SPOT HELD FOR ${view.child}`
          : 'HALE';
  const headline =
    view.state === 'paid'
      ? "You're in!"
      : view.state === 'expired'
        ? PAYMENT_COPY.holdRanOut
        : view.state === 'full'
          ? PAYMENT_COPY.filledUp
          : view.state === 'failed'
            ? PAYMENT_COPY.failedHeading
            : (view.program ?? view.provider ?? 'Payment');
  const sub =
    view.state === 'paid'
      ? [view.program, view.level?.split('·')[0]?.trim(), view.provider].filter(Boolean).join(' · ')
      : view.state === 'expired'
        ? view.tryLabel
          ? PAYMENT_COPY.grabbing(view.child)
          : PAYMENT_COPY.expiredClosed
        : view.state === 'full'
          ? PAYMENT_COPY.notCharged
          : view.state === 'failed'
            ? PAYMENT_COPY.failedLine
            : levelLine;
  const stub =
    view.state === 'paid'
      ? [
          view.confirmation
            ? cell(PAYMENT_COPY.confirmation, view.confirmation, null, false)
            : null,
          view.firstClass
            ? cell(PAYMENT_COPY.firstClass, view.firstClass, view.firstClassNote, false)
            : null,
          view.where ? cell(PAYMENT_COPY.where, view.where, view.whereNote, true) : null,
        ]
      : view.state === 'expired' || view.state === 'failed'
        ? [
            view.program
              ? cell(
                  PAYMENT_COPY.classLabel,
                  view.program,
                  view.level?.split('·')[0]?.trim() ?? null,
                  false,
                )
              : null,
            view.when ? cell(PAYMENT_COPY.when, view.when, view.dates, false) : null,
            view.where ? cell(PAYMENT_COPY.where, view.where, null, true) : null,
          ]
        : view.state === 'full'
          ? [
              view.program ? cell(PAYMENT_COPY.classLabel, view.program, view.when, false) : null,
              view.where ? cell(PAYMENT_COPY.where, view.where, view.whereNote, false) : null,
              view.price ? cell(PAYMENT_COPY.total, view.price, null, true) : null,
            ]
          : [
              view.when ? cell(PAYMENT_COPY.when, view.when, null, false) : null,
              view.dates ? cell(PAYMENT_COPY.dates, view.dates, view.datesNote, false) : null,
              view.where ? cell(PAYMENT_COPY.where, view.where, view.whereNote, true) : null,
            ];
  const status =
    view.state === 'paid'
      ? PAYMENT_COPY.registered
      : view.state === 'full'
        ? PAYMENT_COPY.classFull
        : view.state === 'failed'
          ? PAYMENT_COPY.failedKicker
          : view.state === 'expired'
            ? PAYMENT_COPY.holdEnded(view.endedLabel ?? held)
            : held
              ? PAYMENT_COPY.heldUntil(held)
              : 'Pay';
  const cta =
    view.state === 'paid'
      ? PAYMENT_COPY.seeDetails
      : view.state === 'full'
        ? PAYMENT_COPY.seeOptions
        : view.state === 'expired' || view.state === 'failed'
          ? PAYMENT_COPY.seeStatus
          : view.price
            ? PAYMENT_COPY.tapToPay(view.price)
            : PAYMENT_COPY.seeDetails;
  const navyCta = view.state === 'ready' || view.state === 'paying';
  const rooms = view.options?.length ?? 0;

  return (
    <div
      style={{
        width: WIDTH,
        height: HEIGHT,
        display: 'flex',
        flexDirection: 'column',
        background: CREAM,
        color: INK,
        fontFamily: 'Figtree',
        position: 'relative',
      }}
    >
      <div
        style={{
          height: 124,
          background: YELLOW,
          borderBottom: `3px solid ${INK}`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 60px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          {logo ? (
            <img src={logo} width={62} height={62} alt="" style={{ borderRadius: 18 }} />
          ) : (
            <div style={{ width: 62, height: 62 }} />
          )}
          <div style={{ fontFamily: 'Fraunces', fontSize: 42, fontWeight: 700 }}>Hale</div>
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            background: '#fff',
            border: `3px solid ${INK}`,
            borderRadius: 999,
            padding: '10px 28px',
            fontSize: 30,
            fontWeight: 700,
          }}
        >
          <PaymentOgPillIcon state={view.state} />
          <div>{status}</div>
        </div>
      </div>
      <div style={{ display: 'flex', flex: 1, position: 'relative' }}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            flex: 1,
            padding: '28px 40px 0 60px',
            position: 'relative',
          }}
        >
          <div style={{ fontSize: 24, fontWeight: 700, letterSpacing: 1.5, color: '#3A4A6B' }}>
            {kicker}
          </div>
          <div
            style={{
              fontFamily: 'Fraunces',
              fontSize: paid || expired || full ? 72 : 84,
              fontWeight: 600,
              lineHeight: 1,
              marginTop: 10,
            }}
          >
            {headline}
          </div>
          {sub ? <div style={{ fontSize: 30, fontWeight: 600, marginTop: 14 }}>{sub}</div> : null}
          {view.state === 'ready' || view.state === 'paying' ? (
            <svg
              width="200"
              height="50"
              viewBox="0 0 200 50"
              style={{ position: 'absolute', right: 20, bottom: 12 }}
              aria-hidden="true"
            >
              <path
                d="M0 12 q 16 -6 32 0 t 32 0 t 32 0 t 32 0 t 32 0 t 32 0"
                fill="none"
                stroke="#17294A"
                strokeOpacity="0.16"
                strokeWidth="3"
              />
              <path
                d="M0 28 q 16 -6 32 0 t 32 0 t 32 0 t 32 0 t 32 0 t 32 0"
                fill="none"
                stroke="#17294A"
                strokeOpacity="0.16"
                strokeWidth="3"
              />
            </svg>
          ) : null}
        </div>
        <div
          style={{
            width: 400,
            borderLeft: `4px dashed ${INK}`,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            padding: '8px 44px',
          }}
        >
          {stub.filter((item): item is ReactElement => item !== null)}
        </div>
      </div>
      <div
        style={{
          height: 116,
          borderTop: `3px solid ${INK}`,
          background: '#fff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 60px',
        }}
      >
        {full ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              fontSize: 28,
              fontWeight: 700,
            }}
          >
            <div
              style={{
                width: 46,
                height: 46,
                borderRadius: 23,
                background: YELLOW,
                border: `3px solid ${INK}`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              {rooms}
            </div>
            {PAYMENT_COPY.otherTimes(rooms)}
          </div>
        ) : (
          <Steps paid={paid} />
        )}
        <Pill navy={navyCta}>
          {cta}
          <Arrow color={navyCta ? CREAM_INK : INK} />
        </Pill>
      </div>
      <div
        style={{
          position: 'absolute',
          left: 785,
          top: 109,
          width: 30,
          height: 30,
          borderRadius: 15,
          background: CREAM,
          border: `3px solid ${INK}`,
        }}
      />
      <div
        style={{
          position: 'absolute',
          left: 785,
          bottom: 101,
          width: 30,
          height: 30,
          borderRadius: 15,
          background: CREAM,
          border: `3px solid ${INK}`,
        }}
      />
    </div>
  );
}

/** Static link card. The hold time is a formatted clock, not a ticking ring. */
export function renderPaymentCard(view: PaymentHandoffView): ImageResponse {
  const face = sanitizePaymentView(view);
  const logo = logoSrc();
  const loaded = fonts();
  const shared = { width: WIDTH, height: HEIGHT };
  if (loaded.length === 0) return new ImageResponse(<Card view={face} logo={logo} />, shared);
  return new ImageResponse(<Card view={face} logo={logo} />, { ...shared, fonts: loaded });
}
