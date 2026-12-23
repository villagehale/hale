import { foldWords } from '../parent-quote';
import type {
  CartDifference,
  CartRead,
  SignupTermsAmount,
  SignupTermsApprovedSession,
  SignupTermsTaxBound,
} from './types';

/**
 * VIL-715 · the one comparison between what the parent approved and what is in the cart.
 * Pure. Any difference stops the run before the card is used, and a field it needs that
 * the cart did not show never passes. A cart that reads lower than the approval also
 * stops: the ticket says any difference, and a lower total can mean the wrong class.
 */
export type CartForCompare = CartRead & {
  totalCents: number | null;
  taxCents: number | null;
  feesCents: number | null;
  currency: string | null;
};

const NAIVE_START = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?)?$/;
const OFFSET_START = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A bound start as wall-clock date and time in the portal's zone, or null when unreadable. */
export function boundWallClock(
  startsAt: string,
  timeZone: string,
): { date: string; time: string | null } | null {
  const raw = startsAt.trim();
  const naive = NAIVE_START.exec(raw);
  if (naive?.[1]) return { date: naive[1], time: naive[2] ?? null };
  if (!OFFSET_START.test(raw)) return null;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value;
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')}`,
  };
}

/** One name's words start with the other's: "Anne" and "Anne Marie", never "Anne Marie" and "Anne Sophie". */
function sharesLead(a: readonly string[], b: readonly string[]): boolean {
  const shorter = a.length <= b.length ? a : b;
  const longer = shorter === a ? b : a;
  return shorter.length > 0 && shorter.every((word, index) => word === longer[index]);
}

/**
 * The cart's name is this child's: the whole stored name, or a shorter or longer form of it
 * (a surname added, a middle name dropped) that no other child in the family could also be.
 */
function namesChild(
  cartName: string,
  who: { childFirstName: string; siblingFirstNames: readonly string[] },
): boolean {
  const words = (name: string) => foldWords(name).split(' ').filter(Boolean);
  const cart = words(cartName);
  const child = words(who.childFirstName);
  if (cart.length > 0 && cart.join(' ') === child.join(' ')) return true;
  if (!sharesLead(cart, child)) return false;
  return !who.siblingFirstNames.some((name) => sharesLead(cart, words(name)));
}

/** The cart's course cell is this id, or the id printed after the class name. */
function showsCourseId(shown: string, id: string): boolean {
  const cell = foldWords(shown);
  const want = foldWords(id);
  if (want.length === 0) return false;
  return cell === want || cell.endsWith(` ${want}`) || cell.endsWith(`-${want}`);
}

/**
 * The cart line is this class: the stored name, or that name followed by the
 * activity number the cart printed.
 */
function showsClassName(boundName: string, cartLabel: string, shownId: string | null): boolean {
  const name = foldWords(boundName);
  const label = foldWords(cartLabel);
  if (name.length === 0 || label.length === 0) return false;
  if (label === name) return true;
  const prefix = `${name} - `;
  if (!label.startsWith(prefix)) return false;
  const rest = label.slice(prefix.length);
  if (rest.length === 0 || rest.includes(' ')) return false;
  if (shownId !== null && showsCourseId(shownId, rest)) return true;
  return rest.length <= 12 && [...rest].every((ch) => ch >= '0' && ch <= '9');
}

function comparesProgram(
  bound: SignupTermsApprovedSession,
  cart: CartForCompare,
): CartDifference | null {
  // Only a page's own ids can be compared with a cart's code. With none, the name decides.
  // ActiveNet stores the detail-page id and the cart prints the activity number, so a
  // miss falls through to the class name. Date, time, child and price still compare.
  const shownId = cart.provider_course_id;
  if (shownId !== null && bound.program.courseIds.length > 0) {
    if (bound.program.courseIds.some((id) => showsCourseId(shownId, id))) return null;
    if (cart.session_label === null || bound.program.name === null) return 'session';
    return showsClassName(bound.program.name, cart.session_label, shownId) ? null : 'session';
  }
  if (cart.session_label === null || bound.program.name === null) return 'unread';
  return showsClassName(bound.program.name, cart.session_label, cart.provider_course_id)
    ? null
    : 'session';
}

function comparesWhen(
  bound: SignupTermsApprovedSession,
  cart: CartForCompare,
  timeZone: string,
): CartDifference | null {
  const wall = boundWallClock(bound.startsAt, timeZone);
  if (wall === null || cart.session_date === null) return 'unread';
  if (cart.session_date !== wall.date) return 'session';
  if (cart.session_time === null || wall.time === null) return bound.sharesDate ? 'session' : null;
  return wallTime(cart.session_time) === wall.time ? null : 'session';
}

/** A cart's `9:30` is `09:30`. Anything else stays what it is, and differs. */
function wallTime(time: string): string {
  const parts = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  return parts?.[1] && parts[2] ? `${parts[1].padStart(2, '0')}:${parts[2]}` : time;
}

/** The tax allowed on one rate: this province's, within a cent, or up to the ceiling. */
function taxFits(rate: number, tax: number, bound: SignupTermsTaxBound): boolean {
  if (bound.kind === 'rate') {
    return Math.abs(tax - Math.round((rate * bound.basisPoints) / 10_000)) <= 1;
  }
  return tax * 10_000 <= rate * bound.basisPoints;
}

/** This total, on this amount, is a $0 order: a free class, or the free rate of a pair. */
export function chargesNothing(amount: SignupTermsAmount, total: number | null): boolean {
  if (total !== 0) return false;
  return amount.kind === 'free' || (amount.kind === 'exact' && amount.cents.includes(0));
}

/** A pick holding a session with no stated price: the run never goes past checkout. */
export function hasUnstatedPrice(
  sessions: readonly Pick<SignupTermsApprovedSession, 'amount'>[],
): boolean {
  return sessions.some((session) => session.amount.kind === 'unstated');
}

/** The highest total this amount can pass with: the rate, tax included. */
export function mostAllowedCents(amount: SignupTermsAmount): number {
  if (amount.kind === 'free' || amount.kind === 'unstated') return 0;
  const top = Math.max(...amount.cents);
  if (amount.plusTax === null) return top;
  return (
    top +
    (amount.plusTax.kind === 'rate'
      ? Math.round((top * amount.plusTax.basisPoints) / 10_000) + 1
      : Math.floor((top * amount.plusTax.basisPoints) / 10_000))
  );
}

function comparesFinalExact(
  amount: Extract<SignupTermsAmount, { kind: 'exact' }>,
  cart: CartForCompare,
  total: number,
): CartDifference | null {
  if (cart.feesCents === null) return 'unread';
  const gap = cart.feesCents > 0 ? 'fees' : 'price';
  if (amount.plusTax === null) {
    if (cart.feesCents > 0) return 'fees';
    return amount.cents.includes(total) ? null : 'price';
  }
  if (cart.taxCents === null) return 'unread';
  const rate = amount.cents.find((cents) => cents + (cart.taxCents as number) === total);
  if (rate === undefined || cart.feesCents > 0) return gap;
  return taxFits(rate, cart.taxCents, amount.plusTax) ? null : 'price';
}

function comparesAmount(
  amount: SignupTermsAmount,
  cart: CartForCompare,
  stage: 'cart' | 'final',
): CartDifference | null {
  // Nothing was bound to compare, and the hold stops the run before any payment.
  if (amount.kind === 'unstated') return null;
  const total = cart.totalCents;
  if (total === null) return 'unread';
  if (amount.kind === 'free') return total === 0 ? null : 'price';
  if (chargesNothing(amount, total)) return null;
  // A paid cart that did not state its currency cannot be compared. An approval
  // that stored no currency still compares the cents against the cart's stated
  // currency. Two stated currencies that differ are a price difference.
  if (cart.currency === null) return 'unread';
  if (amount.currency !== null && cart.currency !== amount.currency) return 'price';
  if (stage === 'cart') return total > 0 && total <= mostAllowedCents(amount) ? null : 'price';
  return comparesFinalExact(amount, cart, total);
}

export function compareCart(
  bound: SignupTermsApprovedSession,
  cart: CartForCompare,
  who: { childFirstName: string; siblingFirstNames: readonly string[]; timeZone: string },
  stage: 'cart' | 'final',
): CartDifference[] {
  const differences: (CartDifference | null)[] = [
    comparesProgram(bound, cart),
    comparesWhen(bound, cart, who.timeZone),
    cart.participant_first_name === null
      ? 'unread'
      : namesChild(cart.participant_first_name, who)
        ? null
        : 'kid',
    cart.line_count === null || cart.quantity === null
      ? 'unread'
      : cart.line_count === 1 && cart.quantity === 1
        ? null
        : 'quantity',
    comparesAmount(bound.amount, cart, stage),
  ];
  return [...new Set(differences.filter((item): item is CartDifference => item !== null))];
}
