import { NextResponse } from 'next/server';
import { db } from '~/lib/db';
import { paymentPageView } from '~/lib/signup/payment-handoff/http';

export const runtime = 'nodejs';

const PRIVATE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } as const;

/** POST /api/signup/l/:code/view — the parent opened the page. Empty 204. */
export async function POST(
  _req: Request,
  context: { params: Promise<{ code: string }> },
): Promise<Response> {
  const { code } = await context.params;
  const viewed = await paymentPageView(db(), code, new Date());
  if (viewed !== 'ok') {
    return NextResponse.json({ error: 'gone' }, { status: 404, headers: PRIVATE });
  }
  return new NextResponse(null, { status: 204, headers: PRIVATE });
}
