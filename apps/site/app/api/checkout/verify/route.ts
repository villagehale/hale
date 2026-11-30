import { NextResponse } from 'next/server';
import { APP_URL } from '~/lib/app-url';
import { checkoutTargetFromBody } from '~/lib/billing/checkout-cookie';
import { vercelProtectionBypassHeaders } from '~/lib/billing/checkout-success';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store' };

/** The page posts the code and the number on it here. hale-web binds the number only after it matches. */
export async function POST(request: Request): Promise<Response> {
  const body = await readBody(request);
  const target = await checkoutTargetFromBody(body, request.headers.get('cookie'));
  if (!target) {
    return NextResponse.json({ status: 'no_payment' }, { status: 400, headers: NO_STORE });
  }
  const code = typeof body?.code === 'string' ? body.code.slice(0, 12) : '';
  if (!code) {
    return NextResponse.json({ status: 'wrong_code' }, { status: 400, headers: NO_STORE });
  }
  const phone = typeof body?.phone === 'string' ? body.phone.slice(0, 24) : undefined;
  try {
    const res = await fetch(`${APP_URL.replace(/\/$/, '')}/api/billing/pricing-checkout/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...vercelProtectionBypassHeaders() },
      body: JSON.stringify({ ...target, code, phone }),
      cache: 'no-store',
    });
    const payload = (await res.json().catch(() => null)) as {
      status?: unknown;
      attemptsRemaining?: unknown;
    } | null;
    const status = typeof payload?.status === 'string' ? payload.status : 'no_pending';
    const attemptsRemaining =
      typeof payload?.attemptsRemaining === 'number' ? payload.attemptsRemaining : undefined;
    return NextResponse.json(
      { status, ...(attemptsRemaining !== undefined ? { attemptsRemaining } : {}) },
      { status: res.ok ? 200 : 502, headers: NO_STORE },
    );
  } catch {
    return NextResponse.json({ status: 'no_pending' }, { status: 502, headers: NO_STORE });
  }
}

type VerifyBody = {
  checkoutRef?: unknown;
  sessionId?: unknown;
  phone?: unknown;
  code?: unknown;
};

async function readBody(request: Request): Promise<VerifyBody | null> {
  const text = await request.text();
  if (text.length > 2000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as VerifyBody) : null;
  } catch {
    return null;
  }
}
