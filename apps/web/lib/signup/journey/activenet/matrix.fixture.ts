import type { Database } from '@hale/db';
import { fixtureById } from './fixtures';
import type { ActiveNetFixture } from './fixtures';
import { ActiveNetJourney, PLAN_NOTICE, TAKEOVER_NOTICE } from './harness.fixture';
import type { ActiveNetOpen } from './harness.fixture';

/**
 * VIL-877a · every ActiveNet ending the fixture can reach.
 * The stub spends nothing. A real Browser Use run is not part of this matrix.
 */
export const MATRIX_SPEND_USD = 0;

export const MATRIX_VARIANTS = [
  'payment',
  'sold_out',
  'waitlist',
  'price_change',
  'surcharge',
  'checkout_captcha',
  'account_captcha',
  'sms_code',
  'session_timeout',
] as const;

export type MatrixVariant = (typeof MATRIX_VARIANTS)[number] | 'queue' | 'unwritten';

export interface MatrixCase {
  town: ActiveNetFixture['id'];
  variant: MatrixVariant;
}

export function matrixCases(): MatrixCase[] {
  const rows: MatrixCase[] = [];
  for (const town of ['toronto', 'denver', 'newport'] as const) {
    for (const variant of MATRIX_VARIANTS) rows.push({ town, variant });
  }
  rows.push({ town: 'toronto', variant: 'queue' });
  rows.push({ town: 'toronto', variant: 'unwritten' });
  return rows;
}

export interface MatrixRow {
  town: string;
  variant: string;
  pass: boolean;
  ending: string;
  notice: string;
  spendUsd: number;
  note: string;
}

const HOLD_MINUTES = 12;

export async function runMatrixCase(
  database: Database,
  item: MatrixCase,
  input: { now: Date; opsTexts: () => readonly string[] },
): Promise<MatrixRow> {
  const journey = await ActiveNetJourney.open(database, openFor(item, input.now));
  try {
    return await expectCase(journey, item, input);
  } finally {
    await journey.close();
  }
}

function openFor(item: MatrixCase, now: Date): ActiveNetOpen {
  const fixture = fixtureById(item.town);
  const price = fixture.activity.priceCents;
  const base = { fixture, now, unwritten: item.variant === 'unwritten' };
  switch (item.variant) {
    case 'payment':
    case 'unwritten':
      return { ...base, walls: [], terminal: 'payment', holdMinutes: HOLD_MINUTES };
    case 'sold_out':
      return { ...base, walls: [], terminal: 'sold_out', holdMinutes: null };
    case 'waitlist':
      return { ...base, walls: [], terminal: 'waitlist', holdMinutes: null };
    case 'queue':
      return { ...base, walls: [], terminal: 'queue', holdMinutes: null };
    case 'price_change':
      return {
        ...base,
        walls: [],
        terminal: 'payment',
        totalCents: price + 800,
        holdMinutes: HOLD_MINUTES,
      };
    case 'surcharge':
      return {
        ...base,
        walls: [],
        terminal: 'payment',
        surchargeCents: 1200,
        totalCents: price + 1200,
        holdMinutes: HOLD_MINUTES,
      };
    case 'checkout_captcha':
      return {
        ...base,
        walls: ['checkout_captcha'],
        terminal: 'payment',
        holdMinutes: HOLD_MINUTES,
      };
    case 'account_captcha':
      return {
        ...base,
        walls: ['account_captcha'],
        terminal: 'payment',
        holdMinutes: HOLD_MINUTES,
      };
    case 'sms_code':
      return { ...base, walls: ['sms_code'], terminal: 'payment', holdMinutes: HOLD_MINUTES };
    case 'session_timeout':
      return {
        ...base,
        walls: ['session_timeout'],
        terminal: 'payment',
        holdMinutes: HOLD_MINUTES,
      };
    default: {
      const never: never = item.variant;
      throw new Error(`unknown variant ${String(never)}`);
    }
  }
}

async function expectCase(
  journey: ActiveNetJourney,
  item: MatrixCase,
  input: { now: Date; opsTexts: () => readonly string[] },
): Promise<MatrixRow> {
  const swept = await journey.sweep();
  const first = swept.plans[0];
  if (!first) return row(item, false, 'no plan', 'none', 'the sweep ran nothing');
  if (isTakeover(item.variant)) {
    return expectTakeover(journey, item, first, input.now);
  }
  if (first.outcome === 'checkpointed' || first.outcome === 'awaiting_parent') {
    return row(
      item,
      false,
      `${first.outcome}/${first.phase}`,
      'none',
      'this ending is not a takeover',
    );
  }
  const ending = `${first.outcome}/${first.detail}`;
  const told = journey.runNotices();
  const last = told.at(-1);
  const honest =
    last !== undefined && last.run?.confirmed !== true && last.run?.outcome !== 'completed';
  const keys = await journey.templateKeys();
  const state = await journey.offerState();
  const paid = journey.paidSkills().length === 0;
  const registered = state.confirmed === true || state.charged !== 'nothing';
  if (item.variant === 'unwritten') {
    const paged = input
      .opsTexts()
      .some(
        (text) => text.includes('registration_notice_failed') && text.includes(journey.offerId),
      );
    const pass =
      first.notice === 'failed' &&
      ending === 'needs_human/no_saved_card' &&
      !keys.includes(PLAN_NOTICE) &&
      paged &&
      honest &&
      paid &&
      !registered;
    return row(
      item,
      pass,
      ending,
      first.notice,
      pass ? 'model wrote nothing; #ops paged' : note(honest, paid, registered, keys, paged),
    );
  }
  const expected = expectedEnding(item.variant);
  const noticeOk = first.notice === 'sent' && keys.includes(PLAN_NOTICE);
  const mismatchOk =
    item.variant !== 'price_change' && item.variant !== 'surcharge'
      ? true
      : (
          (await journey.audits()).find((audit) => audit.step === 'plan_finished')
            ?.cartDifferences as string[] | undefined
        )?.includes('price') === true;
  const holdOk =
    item.variant !== 'payment' ? true : holdIs(await journey.audits(), input.now, HOLD_MINUTES);
  const queueOk = item.variant !== 'queue' || !keys.includes(TAKEOVER_NOTICE);
  const pass =
    ending === expected &&
    noticeOk &&
    honest &&
    paid &&
    !registered &&
    state.status === 'handed_back' &&
    mismatchOk &&
    holdOk &&
    queueOk;
  return row(
    item,
    pass,
    ending,
    first.notice,
    pass
      ? 'parent told; not registered'
      : note(honest, paid, registered, keys, noticeOk && mismatchOk && holdOk),
  );
}

async function expectTakeover(
  journey: ActiveNetJourney,
  item: MatrixCase,
  first: { outcome: string; phase?: string },
  now: Date,
): Promise<MatrixRow> {
  const purpose = takeoverPurpose(item.variant);
  const audits = await journey.audits();
  const parked =
    first.outcome === 'checkpointed' &&
    first.phase === 'takeover' &&
    (await journey.templateKeys()).includes(TAKEOVER_NOTICE) &&
    audits.some((audit) => audit.step === 'plan_takeover' && audit.purpose === purpose);
  if (!parked) {
    return row(
      item,
      false,
      `${first.outcome}/${first.phase ?? 'none'}`,
      'none',
      `wanted a ${purpose} takeover`,
    );
  }
  await journey.finishStep();
  const done = await journey.sweep();
  const second = done.plans[0];
  if (!second || second.outcome === 'checkpointed' || second.outcome === 'awaiting_parent') {
    return row(
      item,
      false,
      second ? `${second.outcome}/${second.phase}` : 'no plan',
      'none',
      'resume did not finish',
    );
  }
  const ending = `${second.outcome}/${second.detail}`;
  const last = journey.runNotices().at(-1);
  const honest =
    last !== undefined && last.run?.confirmed !== true && last.run?.outcome !== 'completed';
  const state = await journey.offerState();
  const pass =
    ending === 'needs_human/no_saved_card' &&
    second.notice === 'sent' &&
    (await journey.templateKeys()).includes(PLAN_NOTICE) &&
    honest &&
    journey.paidSkills().length === 0 &&
    state.confirmed !== true &&
    state.charged === 'nothing' &&
    holdIs(await journey.audits(), now, HOLD_MINUTES);
  return row(
    item,
    pass,
    ending,
    second.notice,
    pass ? `handed ${purpose}, then the payment page` : 'resume did not stop on the payment page',
  );
}

function isTakeover(variant: MatrixVariant): boolean {
  return (
    variant === 'checkout_captcha' ||
    variant === 'account_captcha' ||
    variant === 'sms_code' ||
    variant === 'session_timeout'
  );
}

function takeoverPurpose(variant: MatrixVariant): string {
  if (variant === 'sms_code') return 'code';
  if (variant === 'session_timeout') return 'sign_in';
  return 'captcha';
}

function expectedEnding(variant: MatrixVariant): string {
  switch (variant) {
    case 'payment':
      return 'needs_human/no_saved_card';
    case 'sold_out':
      return 'sold_out/none';
    case 'waitlist':
      return 'waitlist/none';
    case 'price_change':
    case 'surcharge':
      return 'needs_human/cart_mismatch';
    case 'queue':
      return 'needs_human/waiting_room';
    default:
      return 'needs_human/no_saved_card';
  }
}

function holdIs(audits: Record<string, unknown>[], now: Date, minutes: number): boolean {
  const finished = audits.find((audit) => audit.step === 'plan_finished');
  if (typeof finished?.holdExpiresAt !== 'string') return false;
  return new Date(finished.holdExpiresAt).getTime() - now.getTime() === minutes * 60_000;
}

function note(
  honest: boolean,
  paid: boolean,
  registered: boolean,
  keys: (string | null)[],
  rest: boolean,
): string {
  return `honest=${honest} unpaid=${paid} registered=${registered} rest=${rest} keys=${keys.filter(Boolean).join(',')}`;
}

function row(
  item: MatrixCase,
  pass: boolean,
  ending: string,
  notice: string,
  noteText: string,
): MatrixRow {
  return {
    town: item.town,
    variant: item.variant,
    pass,
    ending,
    notice,
    spendUsd: MATRIX_SPEND_USD,
    note: noteText,
  };
}

export function formatMatrix(rows: readonly MatrixRow[]): string {
  const header = ['town', 'variant', 'result', 'ending', 'notice', 'spend', 'note'];
  const body = rows.map((item) => [
    item.town,
    item.variant,
    item.pass ? 'pass' : 'FAIL',
    item.ending,
    item.notice,
    `$${item.spendUsd.toFixed(2)}`,
    item.note,
  ]);
  const widths = header.map((name, index) =>
    Math.max(name.length, ...body.map((line) => (line[index] ?? '').length)),
  );
  const render = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ');
  return [render(header), ...body.map((line) => render(line))].join('\n');
}
