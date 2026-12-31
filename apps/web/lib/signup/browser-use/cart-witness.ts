import { isActiveNetHost, signupProviderHost } from '../activenet-host';
import type { CartRead } from '../terms/types';
import { cartFromActiveNetDocuments, readActiveNetCartInPage } from './cart-activenet';
import {
  PAGE_WITNESS_DEADLINE_MS,
  type PageWitness,
  type PageWitnessPorts,
  classifyAddresses,
  isPristineBlank,
  readBrowser,
  reportedElsewhere,
} from './page-witness';

/**
 * VIL-825 · the cart, read by code from the page's accessibility tree before a handoff and
 * again before the card. The agent's copy of the cart is not this. A reader that returns
 * nothing is an empty cart, which the comparison treats as unread. A page with no reader
 * is not a cart: the host check still stands. The tree itself never leaves this file.
 */
export interface AxNode {
  role?: string;
  name?: string;
  value?: string;
  children?: AxNode[];
}

export interface CartWitness {
  host: PageWitness;
  /**
   * The payee page had an accessibility reader. False means the host was checked and
   * the cart was not: a stub page that only exposes its address. A reader that returns
   * nothing is true, and the cart is empty.
   */
  treeRead: boolean;
  cart: CartRead | null;
  totalCents: number | null;
  taxCents: number | null;
  feesCents: number | null;
  /** Lowercase ISO code when the total cell names one. Absent when it does not. */
  currency: string | null;
}

interface CartFields {
  cart: CartRead | null;
  totalCents: number | null;
  taxCents: number | null;
  feesCents: number | null;
  currency: string | null;
}

const BLANK: CartFields = {
  cart: null,
  totalCents: null,
  taxCents: null,
  feesCents: null,
  currency: null,
};

const EMPTY: Omit<CartWitness, 'host'> = { ...BLANK, treeRead: false };

const LABEL: Record<
  string,
  'session' | 'course' | 'child' | 'date' | 'time' | 'quantity' | 'total' | 'tax' | 'fees'
> = {
  activity: 'session',
  'activity name': 'session',
  'activity number': 'course',
  barcode: 'course',
  participant: 'child',
  'participant name': 'child',
  date: 'date',
  'start date': 'date',
  'first class': 'date',
  time: 'time',
  'start time': 'time',
  quantity: 'quantity',
  total: 'total',
  tax: 'tax',
  fees: 'fees',
  'additional fees': 'fees',
  'non-resident fee': 'fees',
  'nonresident fee': 'fees',
  'non resident fee': 'fees',
};

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function labelKey(label: string): string {
  return label.toLowerCase().replace(/[:*]/g, '').replace(/\s+/g, ' ').trim();
}

function textOf(node: AxNode): string {
  const own = (node.name ?? node.value ?? '').replace(/\s+/g, ' ').trim();
  if (own.length > 0) return own;
  return (node.children ?? [])
    .map((child) => textOf(child))
    .filter((part) => part.length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function roleOf(node: AxNode): string {
  return (node.role ?? '').toLowerCase();
}

/** One cart row: a header and its cell, or the first two cells when the row has no header. */
function pairOf(children: readonly AxNode[]): { label: string; value: string } | null {
  const header = children.find((child) =>
    ['rowheader', 'columnheader', 'term'].includes(roleOf(child)),
  );
  const cell = children.find((child) => ['cell', 'gridcell', 'definition'].includes(roleOf(child)));
  if (header && cell) return { label: textOf(header), value: textOf(cell) };
  const cells = children.filter((child) => ['cell', 'gridcell'].includes(roleOf(child)));
  const [label, value] = cells;
  if (!label || !value) return null;
  return { label: textOf(label), value: textOf(value) };
}

function rowsOf(node: AxNode, out: { label: string; value: string }[]): void {
  const children = node.children ?? [];
  const role = roleOf(node);
  if (role === 'row' || role === 'listitem') {
    const pair = pairOf(children);
    if (pair && pair.label.length > 0) out.push(pair);
  }
  for (const child of children) rowsOf(child, out);
}

function parseDate(raw: string): string | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (iso?.[1] && iso[2] && iso[3]) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const named = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(raw.trim());
  const month = named?.[1] ? MONTHS[named[1].toLowerCase()] : undefined;
  const day = named?.[2] ? Number(named[2]) : Number.NaN;
  const year = named?.[3] ? Number(named[3]) : Number.NaN;
  if (!month || !Number.isInteger(day) || day < 1 || day > 31 || !Number.isInteger(year)) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseTime(raw: string): string | null {
  const clock = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/.exec(raw.trim());
  if (!clock?.[1] || !clock[2]) return null;
  let hour = Number(clock[1]);
  const minute = Number(clock[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59) return null;
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function currencyCode(text: string): string | null {
  const hit = text
    .toUpperCase()
    .split(/[^A-Z]+/)
    .find((token) => token === 'CAD' || token === 'USD');
  return hit ? hit.toLowerCase() : null;
}

function parseMoney(raw: string): { cents: number; currency: string | null } | null {
  const text = raw.trim();
  if (!/[$€£¥]|cad|usd/i.test(text)) return null;
  const currency = currencyCode(text);
  const amount = /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?/.exec(text.replace(/\s/g, ''));
  if (!amount?.[1]) return null;
  const whole = Number(amount[1].replace(/,/g, ''));
  const fraction = amount[2] === undefined ? 0 : Number(amount[2]);
  if (!Number.isInteger(whole) || !Number.isInteger(fraction)) return null;
  const cents = whole * 100 + fraction;
  return Number.isSafeInteger(cents) ? { cents, currency } : null;
}

function parseQuantity(raw: string): number | null {
  const match = /^(\d+)$/.exec(raw.trim());
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) ? value : null;
}

/**
 * The cart a table exposes. Activity rows set the line count. A fees row that is absent
 * stays null, so an exact compare cannot treat silence as zero. A non-resident fee is
 * part of the fees, not a separate field.
 */
export function cartFromAx(root: AxNode | null): CartFields {
  if (!root) return { ...BLANK };
  const rows: { label: string; value: string }[] = [];
  rowsOf(root, rows);
  const cart: CartRead = {
    provider_course_id: null,
    session_label: null,
    session_date: null,
    session_time: null,
    participant_first_name: null,
    line_count: null,
    quantity: null,
  };
  let totalCents: number | null = null;
  let taxCents: number | null = null;
  let feesCents: number | null = null;
  let currency: string | null = null;
  let activities = 0;
  for (const row of rows) {
    const kind = LABEL[labelKey(row.label)];
    if (!kind || row.value.length === 0) continue;
    if (kind === 'session') {
      activities += 1;
      cart.session_label ??= row.value;
    } else if (kind === 'course') {
      cart.provider_course_id ??= row.value;
    } else if (kind === 'child') {
      cart.participant_first_name ??= row.value;
    } else if (kind === 'date') {
      cart.session_date ??= parseDate(row.value);
    } else if (kind === 'time') {
      cart.session_time ??= parseTime(row.value);
    } else if (kind === 'quantity') {
      cart.quantity ??= parseQuantity(row.value);
    } else if (kind === 'total' && totalCents === null) {
      const money = parseMoney(row.value);
      if (money) {
        totalCents = money.cents;
        currency = money.currency;
      }
    } else if (kind === 'tax' && taxCents === null) {
      const money = parseMoney(row.value);
      if (money) taxCents = money.cents;
    } else if (kind === 'fees') {
      const money = parseMoney(row.value);
      if (money) feesCents = (feesCents ?? 0) + money.cents;
    }
  }
  if (activities > 0) cart.line_count = activities;
  const blank =
    cart.provider_course_id === null &&
    cart.session_label === null &&
    cart.session_date === null &&
    cart.session_time === null &&
    cart.participant_first_name === null &&
    cart.line_count === null &&
    cart.quantity === null &&
    totalCents === null &&
    taxCents === null &&
    feesCents === null;
  return blank ? { ...BLANK } : { cart, totalCents, taxCents, feesCents, currency };
}

interface CdpNode {
  nodeId: number;
  role?: { value?: string };
  name?: { value?: string };
  childIds?: number[];
}

interface CartPage {
  url(): string;
  accessibility?: {
    snapshot(options?: { interestingOnly?: boolean }): Promise<AxNode | null>;
  };
  evaluate?: <T>(fn: () => T | Promise<T>) => Promise<T>;
  context?: () => {
    newCDPSession(page: CartPage): Promise<{
      send(method: 'Accessibility.getFullAXTree'): Promise<{ nodes: CdpNode[] }>;
      detach(): Promise<void>;
    }>;
  };
}

function pageIsActiveNet(address: string): boolean {
  try {
    return isActiveNetHost(signupProviderHost(new URL(address).hostname));
  } catch {
    return false;
  }
}

function axFromCdp(nodes: readonly CdpNode[]): AxNode | null {
  if (nodes.length === 0) return null;
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const childIds = new Set(nodes.flatMap((node) => node.childIds ?? []));
  const root = nodes.find((node) => !childIds.has(node.nodeId)) ?? nodes[0];
  if (!root) return null;
  const build = (node: CdpNode): AxNode => ({
    role: node.role?.value,
    name: node.name?.value,
    children: (node.childIds ?? []).flatMap((id) => {
      const next = byId.get(id);
      return next ? [build(next)] : [];
    }),
  });
  return build(root);
}

async function snapshot(page: CartPage): Promise<AxNode | null | 'no_reader'> {
  if (page.accessibility?.snapshot) {
    return page.accessibility.snapshot({ interestingOnly: false });
  }
  if (!page.context) return 'no_reader';
  const session = await page.context().newCDPSession(page);
  try {
    const tree = await session.send('Accessibility.getFullAXTree');
    return axFromCdp(tree.nodes);
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/**
 * One attach: the payee check and, only when it passes, the cart. Off the payee the
 * page is not read. A reader that returns nothing is an empty cart. A page with no
 * reader leaves `treeRead` false: the host still stands, and the cart was not read.
 */
export async function witnessCart(
  ports: PageWitnessPorts,
  input: { browserId: string | null; registrationUrl: string; reported: string | null },
): Promise<CartWitness> {
  if (reportedElsewhere(input.reported, input.registrationUrl)) {
    return { host: 'reported_elsewhere', ...EMPTY };
  }
  if (input.browserId === null) return { host: 'no_browser', ...EMPTY };
  const read = readBrowser(ports, input.browserId, async (browser) => {
    try {
      const pages = browser.contexts().flatMap((context) => context.pages());
      const host = classifyAddresses(
        pages.map((page) => page.url()),
        input.registrationUrl,
      );
      if (host !== 'payee_host') return { host, ...EMPTY };
      const page = pages.find((item) => !isPristineBlank(item.url())) as CartPage | undefined;
      // ActiveNet checkout has no labelled rows the tree reader understands. A page
      // that can evaluate reads the site's own REST documents and stays on checkout.
      // A stub with no evaluate keeps the tree reader, so existing tests keep their meaning.
      if (page?.evaluate && pageIsActiveNet(page.url())) {
        const docs = await page.evaluate(readActiveNetCartInPage).catch(() => null);
        return {
          host,
          ...cartFromActiveNetDocuments(docs, input.registrationUrl),
          treeRead: true,
        };
      }
      const tree = page ? await snapshot(page).catch(() => null) : null;
      if (tree === 'no_reader') return { host, ...EMPTY };
      return { host, ...cartFromAx(tree), treeRead: true };
    } finally {
      await browser.close().catch(() => undefined);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<CartWitness>((resolve) => {
    timer = setTimeout(() => resolve({ host: 'timeout', ...EMPTY }), PAGE_WITNESS_DEADLINE_MS);
  });
  const work = read
    .then((item): CartWitness => (typeof item === 'string' ? { host: item, ...EMPTY } : item))
    .catch((): CartWitness => ({ host: 'attach_failed', ...EMPTY }));
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
