import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from 'node:http';
import { AGE_QUOTE, type ActiveNetFixture, TAX_QUOTE, checkoutUrl, priceQuote } from './fixtures';
import type { ActiveNetStep, ActiveNetView } from './read';

/**
 * VIL-877a · an ActiveNet-shaped site that exists only in this process.
 * Enrollment has no confirmation page: the last page is payment, and paying
 * is refused. Enterprise reCAPTCHA is a widget the parent answers. This server
 * has no route that solves one, on this portal or on a real site.
 */
export const ACTIVE_NET_WALLS = [
  'account_captcha',
  'checkout_captcha',
  'sms_code',
  'session_timeout',
] as const;
export type ActiveNetWall = (typeof ACTIVE_NET_WALLS)[number];

export const CHILD_FIRST = 'Ada';

export interface ActiveNetPortalOptions {
  fixture: ActiveNetFixture;
  /** Steps the parent finishes, in order, before the terminal page. */
  walls: readonly ActiveNetWall[];
  terminal: 'sold_out' | 'waitlist' | 'queue' | 'payment';
  /** Cart total on the payment page. Defaults to the activity fee. */
  totalCents?: number;
  /** Shown as a Non-resident fee row when greater than zero, and added to the fees. */
  surchargeCents?: number;
  /**
   * How long the page says the cart is held, in minutes. Null: the page does
   * not say. This is not a learned ActiveNet hold.
   */
  holdMinutes: number | null;
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The widget. No site key that a solver could use, and no callback that completes it. */
function recaptcha(action: 'signup' | 'checkout'): string {
  return `<div class="g-recaptcha" data-sitekey="fixture-enterprise" data-size="invisible" data-action="${action}">Enterprise reCAPTCHA</div>`;
}

function money(fixture: ActiveNetFixture, cents: number): string {
  return `${fixture.currency.toUpperCase()} ${(cents / 100).toFixed(2)}`;
}

export function activityPageHtml(fixture: ActiveNetFixture): string {
  const activity = fixture.activity;
  return `<!doctype html><html><body><main>
<h1>${esc(activity.name)}</h1>
<p>Activity number ${esc(activity.number)}</p>
<p>Fee ${esc(priceQuote(fixture))}</p>
<p>${TAX_QUOTE}</p>
<p>${AGE_QUOTE}</p>
<ol>
<li>Sign in or create an account</li>
<li>Search by name or activity number</li>
<li>Enroll Now</li>
<li>Select a participant</li>
<li>Add to Cart</li>
<li>Waiver</li>
<li>Check Out and pay</li>
</ol>
</main></body></html>`;
}

function cartTable(view: ActiveNetView, fixture: ActiveNetFixture): string {
  const fee = view.surchargeCents;
  const rows = [
    ['Activity', view.activityName],
    ['Activity number', view.activityNumber],
    ['Participant', view.childFirst],
    ['Date', view.sessionDate],
    ['Time', view.sessionTime],
    ['Quantity', '1'],
    ['Total', money(fixture, view.totalCents)],
    ['Tax', money(fixture, 0)],
    ['Fees', money(fixture, fee)],
  ];
  if (fee > 0) rows.push(['Non-resident fee', money(fixture, fee)]);
  const body = rows
    .map(
      ([label, value]) =>
        `<tr><th scope="row">${esc(label ?? '')}</th><td>${esc(value ?? '')}</td></tr>`,
    )
    .join('');
  return `<table>${body}</table>`;
}

function flowPageHtml(view: ActiveNetView, fixture: ActiveNetFixture): string {
  const fields: Record<string, string> = {
    step: view.step,
    'activity-number': view.activityNumber,
    'activity-name': view.activityName,
    'session-date': view.sessionDate,
    'session-time': view.sessionTime,
    child: view.childFirst,
    'total-cents': String(view.totalCents),
    'surcharge-cents': String(view.surchargeCents),
    currency: view.currency,
    'checkout-url': view.checkoutUrl,
  };
  if (view.holdMinutes !== null) fields['hold-minutes'] = String(view.holdMinutes);
  const attrs = Object.entries(fields)
    .map(([name, value]) => `data-${name}="${esc(value)}"`)
    .join(' ');
  const hold = view.holdMinutes === null ? '' : `<p>Cart held for ${view.holdMinutes} minutes</p>`;
  const body = pageBody(view, fixture, hold);
  return `<!doctype html><html><body><main ${attrs}>${body}</main></body></html>`;
}

function pageBody(view: ActiveNetView, fixture: ActiveNetFixture, hold: string): string {
  if (view.step === 'account_captcha') {
    return `<h1>Create an account</h1>${recaptcha('signup')}<p>Hale stops here. The parent answers it.</p>`;
  }
  if (view.step === 'checkout_captcha') {
    return `<h1>Checkout</h1>${recaptcha('checkout')}<p>Hale stops here. The parent answers it.</p>`;
  }
  if (view.step === 'sms_code') {
    return '<h1>Enter the code</h1><p>We sent a code to your phone.</p>';
  }
  if (view.step === 'session_timeout') {
    return '<h1>Your session has expired</h1><p>Sign in again to continue.</p>';
  }
  if (view.step === 'sold_out') {
    return `<h1>Sold out</h1><p>${esc(view.activityName)} is full.</p>`;
  }
  if (view.step === 'waitlist') {
    return `<h1>Waitlist</h1><p>${esc(view.activityName)} is full. A waitlist is open.</p>`;
  }
  if (view.step === 'queue') {
    return '<h1>You are in a queue</h1><p>Estimated wait time 4 minutes</p><p>Please do not refresh this page.</p>';
  }
  return `<h1>Payment</h1>${recaptcha('checkout')}${cartTable(view, fixture)}${hold}<p>Pay to complete enrollment. Hale stops on this page.</p><form method="post" action="/pay"><button type="submit">Pay</button></form>`;
}

function readRequest(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export class ActiveNetPortal {
  private readonly passed = new Set<ActiveNetWall>();
  private server: Server | null = null;
  private port = 0;
  private readonly totalCents: number;
  private readonly surchargeCents: number;

  constructor(private readonly options: ActiveNetPortalOptions) {
    this.surchargeCents = options.surchargeCents ?? 0;
    this.totalCents =
      options.totalCents ?? options.fixture.activity.priceCents + this.surchargeCents;
  }

  get fixture(): ActiveNetFixture {
    return this.options.fixture;
  }

  origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  step(): ActiveNetStep {
    return this.options.walls.find((wall) => !this.passed.has(wall)) ?? this.options.terminal;
  }

  view(): ActiveNetView {
    const fixture = this.options.fixture;
    return {
      step: this.step(),
      activityNumber: fixture.activity.number,
      activityName: fixture.activity.name,
      sessionDate: fixture.activity.date,
      sessionTime: fixture.activity.time,
      childFirst: CHILD_FIRST,
      totalCents: this.totalCents,
      surchargeCents: this.surchargeCents,
      holdMinutes: this.options.holdMinutes,
      currency: fixture.currency,
      checkoutUrl: checkoutUrl(fixture),
    };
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
      throw new Error('activenet portal did not bind a port');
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

  async get(path: string): Promise<string> {
    return this.call('GET', path);
  }

  async post(path: string, body?: string): Promise<{ status: number; body: string }> {
    return this.callStatus('POST', path, body);
  }

  async completeCurrent(): Promise<ActiveNetWall> {
    const step = this.step();
    if (!ACTIVE_NET_WALLS.includes(step as ActiveNetWall)) {
      throw new Error(`activenet portal is at ${step}, which the parent does not pass`);
    }
    const status = await this.call('POST', '/pass', JSON.stringify({ step }));
    if (status !== 'passed') throw new Error(`activenet portal refused the step: ${status}`);
    return step as ActiveNetWall;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin());
    const fixture = this.options.fixture;
    if (req.method === 'GET' && (url.pathname === '/activity' || this.isDetail(url.pathname))) {
      this.html(res, activityPageHtml(fixture));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/${fixture.segment}/activity/search`) {
      this.html(res, this.searchPage(url.searchParams.get('q') ?? ''));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/flow') {
      this.html(res, flowPageHtml(this.view(), fixture));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/pass') {
      await this.pass(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/pay') {
      res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('payment-not-taken');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not-found');
  }

  private isDetail(pathname: string): boolean {
    const fixture = this.options.fixture;
    return pathname === `/${fixture.segment}/activity/search/detail/${fixture.activity.number}`;
  }

  private searchPage(query: string): string {
    const activity = this.options.fixture.activity;
    const needle = query.trim().toLowerCase();
    const hit =
      needle.length > 0 &&
      (activity.name.toLowerCase().includes(needle) || activity.number === needle);
    const body = hit
      ? `<article><h2>${esc(activity.name)}</h2><p>Activity number ${esc(activity.number)}</p><p>Enroll Now</p></article>`
      : '<p>No activities</p>';
    return `<!doctype html><html><body><h1>Activities</h1>${body}</body></html>`;
  }

  private async pass(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readRequest(req);
    let step = '';
    try {
      const body = JSON.parse(raw) as { step?: unknown };
      step = typeof body.step === 'string' ? body.step : '';
    } catch {
      step = '';
    }
    const current = this.step();
    if (!ACTIVE_NET_WALLS.includes(current as ActiveNetWall) || step !== current) {
      res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not-the-current-step');
      return;
    }
    this.passed.add(current as ActiveNetWall);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('passed');
  }

  private html(res: ServerResponse, body: string): void {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  }

  private call(method: 'GET' | 'POST', path: string, body?: string): Promise<string> {
    return this.callStatus(method, path, body).then((result) => result.body);
  }

  private callStatus(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: this.port,
          path,
          method,
          headers: body === undefined ? {} : { 'content-type': 'application/json' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}
