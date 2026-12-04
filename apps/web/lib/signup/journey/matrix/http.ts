import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

export const HTML = 'text/html; charset=utf-8';
export const JSON_TYPE = 'application/json; charset=utf-8';
export const JS = 'text/javascript; charset=utf-8';

export type Handle = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void;

export function send(res: ServerResponse, status: number, body: string, type: string): void {
  res.statusCode = status;
  res.setHeader('content-type', type);
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

export function redirect(res: ServerResponse, location: string, status = 303): void {
  res.statusCode = status;
  res.setHeader('location', location);
  res.setHeader('cache-control', 'no-store');
  res.end();
}

/** Read a small form body. A payment body uses {@link discardBody} instead. */
export async function readBody(req: IncomingMessage, max = 65_536): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > max) {
      req.destroy();
      return '';
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Drain a payment body without concatenating it or keeping the bytes. */
export async function discardBody(req: IncomingMessage): Promise<void> {
  for await (const chunk of req) void chunk;
}

export function formFields(body: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(body)) fields[key] = value;
  return fields;
}

export function hasClearance(req: IncomingMessage, url: URL): boolean {
  const cookie = req.headers.cookie ?? '';
  return (
    /(?:^|;\s*)cf_clearance=ok(?:;|$)/.test(cookie) || url.searchParams.get('clearance') === '1'
  );
}

export async function listen(
  handle: Handle,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const host = req.headers.host ?? '127.0.0.1';
    const url = new URL(req.url ?? '/', `http://${host}`);
    Promise.resolve(handle(req, res, url)).catch(() => {
      if (res.headersSent) return;
      res.statusCode = 500;
      res.end('error');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
