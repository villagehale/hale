import { NextResponse } from 'next/server';
import { APP_URL } from '~/lib/app-url';
import { checkoutTargetFromBody } from '~/lib/billing/checkout-cookie';
import { vercelProtectionBypassHeaders } from '~/lib/billing/checkout-success';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * The page posts here with its checkout ref; the session id and the proof come from the
 * cookie. hale-web sends the Linq code. The browser stays on this site.
 */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const target = await checkoutTargetFromBody(body, request.headers.get('cookie'));
  if (!target) {
    return NextResponse.json(
      { direct: false, status: 'no_payment' },
      { status: 400, headers: NO_STORE },
    );
  }
  const phone = typeof body?.phone === 'string' ? body.phone.slice(0, 24) : undefined;
  return proxy(`${APP_URL.replace(/\/$/, '')}/api/billing/pricing-checkout/code`, {
    ...target,
    phone,
    resend: body?.resend === true,
  });
}

async function proxy(url: string, body: unknown): Promise<Response> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...vercelProtectionBypassHeaders() },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    const payload = await res.json().catch(() => null);
    return NextResponse.json(payload ?? { status: 'send_failed' }, {
      status: res.ok ? 200 : 502,
      headers: NO_STORE,
    });
  } catch {
    return NextResponse.json({ status: 'send_failed' }, { status: 502, headers: NO_STORE });
  }
}

type CodeBody = {
  checkoutRef?: unknown;
  sessionId?: unknown;
  phone?: unknown;
  resend?: unknown;
};

async function readBody(request: Request): Promise<CodeBody | null> {
  const text = await request.text();
  if (text.length > 2000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as CodeBody) : null;
  } catch {
    return null;
  }
}
