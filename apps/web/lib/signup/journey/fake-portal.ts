import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from 'node:http';

/**
 * VIL-877 · a provider site that exists only in this process.
 * The course page is the BookMe4 document pre-flight reads. The flow page is what the
 * browser agent reads. Neither page is parent copy.
 */
/** A public-looking host. `registrationPageUrl` refuses `.test`, and nothing here resolves DNS. */
export const PORTAL_HOST = 'register.example-rec.com';
export const COURSE_ID = 'swim-tot';
export const SESSION_ID = 'sat-0900';
export const SESSION_LABEL = 'Parent and Tot Swim';
export const SESSION_START = '2027-01-09T09:00:00';
export const SESSION_END = '2027-01-09T09:45:00';
export const SESSION_DATE = '2027-01-09';
export const SESSION_TIME = '09:00';
export const CHILD_FIRST = 'Ada';
export const PRICE_CENTS = 9800;

export const PORTAL_WALLS = ['sign_in', 'code', 'captcha'] as const;
export type PortalWall = (typeof PORTAL_WALLS)[number];
export type PortalStep = PortalWall | 'checkout';

const STEPS = new Set<string>([...PORTAL_WALLS, 'checkout']);

export interface PortalView {
  step: PortalStep;
  courseId: string;
  sessionLabel: string;
  sessionDate: string;
  sessionTime: string;
  childFirst: string;
  totalCents: number;
  lineCount: number;
  quantity: number;
  checkoutUrl: string;
}

export function registrationUrl(): string {
  return `https://${PORTAL_HOST}/Clients/BookMe4LandingPages/CoursesLandingPage?courseId=${COURSE_ID}`;
}

/** The course document, the same bytes the loopback server returns for `/course`. */
export function coursePageHtml(): string {
  const model = {
    EventId: COURSE_ID,
    CourseId: COURSE_ID,
    EventName: SESSION_LABEL,
    IsFull: false,
    SpotsLeft: 8,
    MaximumCapacity: 10,
    IsRegistrationClosed: false,
    IsFutureRegistration: false,
    OnlineRegistration: true,
    CanNotBook: false,
    IsWaitListAvailable: false,
    WaitListSpotsLeft: 0,
    PrerequisiteEvents: false,
    MinAge: 1,
    MaxAge: 12,
    StartDateValue: SESSION_START,
    Prices: [
      {
        Name: 'Fee',
        Amount: PRICE_CENTS / 100,
        DisplayAmount: '$98.00',
        DisplayAmountOrAsFree: '$98.00',
        TaxableStateDesc: 'No Tax',
      },
    ],
  };
  return `<html><body><script>var eventInfo = ${JSON.stringify(model)};</script></body></html>`;
}

function flowPageHtml(step: PortalStep): string {
  const fields: Record<string, string> = {
    step,
    'course-id': COURSE_ID,
    'session-label': SESSION_LABEL,
    'session-date': SESSION_DATE,
    'session-time': SESSION_TIME,
    child: CHILD_FIRST,
    'total-cents': String(PRICE_CENTS),
    'line-count': '1',
    quantity: '1',
    'checkout-url': `https://${PORTAL_HOST}/checkout`,
  };
  const attrs = Object.entries(fields)
    .map(([name, value]) => `data-${name}="${value}"`)
    .join(' ');
  return `<html><body><main ${attrs}></main></body></html>`;
}

function attribute(html: string, name: string): string | null {
  const needle = `data-${name}="`;
  const at = html.indexOf(needle);
  if (at < 0) return null;
  const start = at + needle.length;
  const end = html.indexOf('"', start);
  return end < 0 ? null : html.slice(start, end);
}

function required(html: string, name: string): string {
  const value = attribute(html, name);
  if (value === null || value.length === 0) {
    throw new Error(`fake portal page has no data-${name}`);
  }
  return value;
}

function integer(html: string, name: string): number {
  const raw = required(html, name);
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value)) throw new Error(`fake portal data-${name} is not an integer`);
  return value;
}

/** What the browser agent copies off the flow page. Throws when the page is not one of ours. */
export function readFlowPage(html: string): PortalView {
  const step = required(html, 'step');
  if (!STEPS.has(step)) throw new Error(`fake portal page has an unknown step: ${step}`);
  return {
    step: step as PortalStep,
    courseId: required(html, 'course-id'),
    sessionLabel: required(html, 'session-label'),
    sessionDate: required(html, 'session-date'),
    sessionTime: required(html, 'session-time'),
    childFirst: required(html, 'child'),
    totalCents: integer(html, 'total-cents'),
    lineCount: integer(html, 'line-count'),
    quantity: integer(html, 'quantity'),
    checkoutUrl: required(html, 'checkout-url'),
  };
}

function readRequest(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Loopback stand-in for {@link PORTAL_HOST}. Pre-flight and the browser stub both read it
 * over HTTP. A parent finishes the step the page is showing by POSTing `/pass`.
 */
export class FakePortal {
  private readonly passed = new Set<PortalWall>();
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly walls: readonly PortalWall[]) {}

  origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  step(): PortalStep {
    return this.walls.find((wall) => !this.passed.has(wall)) ?? 'checkout';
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
      throw new Error('fake portal did not bind a port');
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

  async read(): Promise<PortalView> {
    return readFlowPage(await this.get('/flow'));
  }

  /** The parent finishes the step the live browser is on. A checkout has nothing to finish. */
  async completeCurrent(): Promise<PortalWall> {
    const step = this.step();
    if (step === 'checkout') throw new Error('fake portal is already at checkout');
    const status = await this.call('POST', '/pass', JSON.stringify({ step }));
    if (status !== 'passed') throw new Error(`fake portal refused the step: ${status}`);
    return step;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin());
    if (req.method === 'GET' && url.pathname === '/course') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(coursePageHtml());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/flow') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(flowPageHtml(this.step()));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/pass') {
      const raw = await readRequest(req);
      let step = '';
      try {
        const body = JSON.parse(raw) as { step?: unknown };
        step = typeof body.step === 'string' ? body.step : '';
      } catch {
        step = '';
      }
      const current = this.step();
      if (current === 'checkout' || step !== current) {
        res.writeHead(409, { 'content-type': 'text/plain' });
        res.end('not-the-current-step');
        return;
      }
      this.passed.add(current);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('passed');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not-found');
  }

  private call(method: 'GET' | 'POST', path: string, body?: string): Promise<string> {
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
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        },
      );
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}
