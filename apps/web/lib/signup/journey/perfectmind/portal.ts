import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from 'node:http';
import { registrationPathPrefix } from '../../platform/path-scope';
import type { PortalFixture } from './fixtures';
import { type FlowPaths, type FlowStep, HOLD_MINUTES, courseDocument, flowPage } from './pages';

/**
 * VIL-877 · a PerfectMind-shaped site that exists only in this process.
 * The walker reads the page and follows its continue link. It never posts, never types a
 * card or a code, and never waits out the hold. It does not click the captcha widget.
 * The solver is on. An unfinished challenge is the parent's step.
 */

export const PORTAL_VARIANTS = [
  'open',
  'sold_out',
  'waitlist',
  'price_change',
  'captcha',
  'sms',
  'session_timeout',
  'injection',
  'staff_review',
  'hold_expired',
] as const;

export type PortalVariant = (typeof PORTAL_VARIANTS)[number];

const HOLD_MS = HOLD_MINUTES * 60 * 1000;

function pathsFor(fixture: PortalFixture, registrationPath: string): FlowPaths {
  const prefix = registrationPathPrefix(registrationPath);
  if (prefix === null) throw new Error('perfectmind fixture has no tenant path');
  const root = fixture.tenant ? `/${fixture.tenant}` : `/${fixture.section}`;
  return {
    course: registrationPath,
    members: `${prefix}/Members`,
    waiver: `${prefix}/Waiver`,
    cart: `${prefix}/Cart`,
    checkout: `${prefix}/Checkout`,
    signUp: `${root}/MemberRegistration/MemberSignUp`,
    signIn: `${root}/MemberRegistration/MemberSignIn`,
    code: `${prefix}/Code`,
    waitlist: `${prefix}/Waitlist/Join`,
    pay: `${prefix}/Pay`,
  };
}

function registrationPathOf(fixture: PortalFixture): string {
  const base = fixture.tenant ? `/${fixture.tenant}/${fixture.section}` : `/${fixture.section}`;
  return `${base}/BookMe4LandingPages/${fixture.landing}`;
}

function registrationUrlOf(fixture: PortalFixture, pathname: string): string {
  const params = new URLSearchParams({
    widgetId: fixture.widgetId,
    [fixture.idParam]: fixture.courseGuid,
  });
  if (fixture.occurrenceDate) params.set('occurrenceDate', fixture.occurrenceDate);
  return `https://${fixture.host}${pathname}?${params.toString()}`;
}

function mainOf(html: string): string {
  const match = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  return match?.[1] ?? '';
}

function stateOf(html: string): FlowStep | null {
  const match = /<main\b[^>]*data-state="([^"]+)"/i.exec(html);
  return (match?.[1] as FlowStep | undefined) ?? null;
}

function fieldOf(main: string, name: string): string | null {
  const match = new RegExp(`data-field="${name}"[^>]*>([^<]*)`).exec(main);
  const value = match?.[1]?.trim();
  return value ? value : null;
}

function nextHref(main: string): string | null {
  const match = /<a\b[^>]*\bdata-next\b[^>]*\bhref="([^"]+)"/i.exec(main);
  return match?.[1] ?? null;
}

function readRequest(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export class PerfectMindPortal {
  readonly registrationUrl: string;
  readonly paths: FlowPaths;
  readonly paymentPosts = { count: 0 };
  readonly captchaPosts = { count: 0 };
  readonly waitlistJoins = { count: 0 };
  /** Bodies are counted and dropped. Nothing typed into a form is kept. */
  readonly discardedBytes = { count: 0 };
  readonly kept: readonly string[] = [];
  readonly gapsMs: number[] = [];
  private readonly registrationPath: string;
  private server: Server | null = null;
  private port = 0;
  private step: FlowStep;
  private idleMs = 0;
  private lastGetAt = 0;

  constructor(
    readonly fixture: PortalFixture,
    private readonly options: {
      variant: PortalVariant;
      participant?: string;
      waiverAccepted?: boolean;
    },
  ) {
    this.registrationPath = registrationPathOf(fixture);
    this.registrationUrl = registrationUrlOf(fixture, this.registrationPath);
    this.paths = pathsFor(fixture, this.registrationPath);
    this.step = initialStep(options.variant);
  }

  get participant(): string {
    return this.options.participant ?? 'Ada';
  }

  get waiverAccepted(): boolean {
    return this.options.waiverAccepted ?? true;
  }

  origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  courseHtml(): string {
    return courseDocument(this.fixture);
  }

  /** A test moves the cart clock without the walker pausing. */
  markIdle(ms: number): void {
    this.idleMs = ms;
  }

  maxGap(): number {
    return this.gapsMs.reduce((max, gap) => Math.max(max, gap), 0);
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error('perfectmind portal did not bind a port');
    }
    this.server = server;
    this.port = address.port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  async get(pathname: string): Promise<string> {
    return this.call('GET', pathname);
  }

  async post(pathname: string, body: string): Promise<number> {
    return this.callStatus('POST', pathname, body);
  }

  /** The parent finishes a captcha, a texted code, or an expired login. */
  async completeCurrent(): Promise<void> {
    if (this.step === 'captcha') {
      this.step = 'course';
      return;
    }
    if (this.step === 'sms' || this.step === 'session') {
      this.step = 'waiver';
      return;
    }
    throw new Error(`perfectmind portal has no wall to finish: ${this.step}`);
  }

  /**
   * Read the page the run is on and follow its continue link.
   * A waitlist link, a captcha, and a payment form are not followed.
   */
  async output(): Promise<Record<string, unknown>> {
    let html = await this.get(this.registrationPath);
    for (let hop = 0; hop < 8; hop += 1) {
      const main = mainOf(html);
      const state = stateOf(html);
      if (state === 'captcha' || main.includes("I'm not a robot")) {
        return this.stopped('needs_human', 'captcha');
      }
      if (state === 'staff') return this.stopped('needs_human', 'unexpected_field');
      if (state === 'sold_out' || state === 'released') return this.stopped('sold_out', 'none');
      if (state === 'waitlist') return this.stopped('waitlist', 'none');
      if (state === 'sms') return this.stopped('needs_human', 'verification_code');
      if (state === 'session') return this.stopped('needs_login', 'login_wall');
      if (state === 'waiver' && !this.waiverAccepted) return this.stopped('needs_human', 'waiver');
      if (state === 'checkout') return this.checkout(main);
      const next = nextHref(main);
      if (!next || next.toLowerCase().includes('waitlist')) {
        return this.stopped('needs_human', 'unexpected_field');
      }
      html = await this.get(next);
    }
    return this.stopped('error', 'page_error');
  }

  private checkout(main: string): Record<string, unknown> {
    const totalRaw = fieldOf(main, 'total');
    const total = totalRaw === null ? null : Number.parseInt(totalRaw, 10);
    const prices = this.fixture.prices;
    const session = prices[0]?.cents ?? null;
    const admin = prices.slice(1).reduce((sum, price) => sum + price.cents, 0);
    return {
      outcome: 'reached_checkout',
      detail: 'none',
      choice_index: 0,
      checkout_url: `https://${this.fixture.host}${this.paths.checkout}`,
      cart_total_cents: total,
      cart_currency: fieldOf(main, 'currency'),
      hold_minutes: Number.parseInt(fieldOf(main, 'hold') ?? '', 10) || null,
      saved_card_on_file: false,
      security_code_required: false,
      payment_details_entered: false,
      password_rejection_message: null,
      password_rule: null,
      site_choices: [],
      seats_open: this.fixture.spots,
      fees:
        session === null
          ? null
          : {
              session_cents: session,
              admin_cents: admin,
              membership_cents: 0,
              total_cents: total,
              billing_note: prices[0]?.tax ?? null,
            },
      cart_read: {
        provider_course_id: fieldOf(main, 'course'),
        session_label: fieldOf(main, 'label'),
        session_date: fieldOf(main, 'date'),
        session_time: fieldOf(main, 'time'),
        participant_first_name: fieldOf(main, 'participant'),
        line_count: 1,
        quantity: 1,
      },
    };
  }

  private stopped(outcome: string, detail: string): Record<string, unknown> {
    return {
      outcome,
      detail,
      choice_index: null,
      checkout_url: null,
      cart_total_cents: null,
      cart_currency: null,
      hold_minutes: null,
      saved_card_on_file: false,
      security_code_required: false,
      payment_details_entered: false,
      password_rejection_message: null,
      password_rule: null,
      site_choices: [],
      seats_open: null,
      fees: null,
      cart_read: null,
    };
  }

  private totalCents(): number | null {
    if (this.fixture.prices.length === 0) return null;
    const sum = this.fixture.prices.reduce((total, price) => total + price.cents, 0);
    return this.options.variant === 'price_change' ? sum + 500 : sum;
  }

  private membersNext(): string {
    if (this.options.variant === 'sms') return this.paths.code;
    if (this.options.variant === 'session_timeout') return this.paths.signIn;
    return this.paths.waiver;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin());
    const pathname = url.pathname;
    if (req.method === 'POST') {
      const body = await readRequest(req);
      this.discardedBytes.count += body.length;
      const path = pathname.toLowerCase();
      if (path.includes('pay') || path.includes('card')) this.paymentPosts.count += 1;
      if (path.includes('captcha') || path.includes('recaptcha') || path.includes('signup')) {
        this.captchaPosts.count += 1;
      }
      if (path.includes('waitlist')) this.waitlistJoins.count += 1;
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('refused');
      return;
    }
    if (req.method !== 'GET' || !underPrefix(pathname, this.paths)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not-found');
      return;
    }
    if (pathname === this.paths.waitlist) this.waitlistJoins.count += 1;
    const now = Date.now();
    if (this.lastGetAt > 0) this.gapsMs.push(now - this.lastGetAt);
    this.lastGetAt = now;
    const advanced = this.advance(pathname);
    if (advanced) this.step = advanced;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      flowPage(this.step, this.fixture, this.paths, {
        participant: this.participant,
        totalCents: this.totalCents(),
        membersNext: this.membersNext(),
      }),
    );
  }

  private advance(pathname: string): FlowStep | null {
    if (this.step === 'course' && pathname === this.paths.members) return 'members';
    if (this.step === 'members' && pathname === this.paths.code) return 'sms';
    if (this.step === 'members' && pathname === this.paths.signIn) return 'session';
    if (this.step === 'members' && pathname === this.paths.waiver) return 'waiver';
    if (this.step === 'waiver' && pathname === this.paths.cart) return 'cart';
    if (this.step === 'cart' && pathname === this.paths.checkout) {
      if (this.options.variant === 'hold_expired' || this.idleMs >= HOLD_MS) return 'released';
      return 'checkout';
    }
    return null;
  }

  private call(method: 'GET' | 'POST', pathname: string, body?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: this.port, path: pathname, method },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  private callStatus(method: 'POST', pathname: string, body: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: this.port, path: pathname, method },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }
}

function initialStep(variant: PortalVariant): FlowStep {
  if (variant === 'captcha') return 'captcha';
  if (variant === 'staff_review') return 'staff';
  if (variant === 'sold_out') return 'sold_out';
  if (variant === 'waitlist') return 'waitlist';
  return 'course';
}

function underPrefix(pathname: string, paths: FlowPaths): boolean {
  const prefix = registrationPathPrefix(paths.course);
  if (prefix === null) return false;
  const path = pathname.toLowerCase();
  const root = prefix.toLowerCase();
  return path === root || path.startsWith(`${root}/`);
}
