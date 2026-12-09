import { NextResponse } from 'next/server';
import { db } from '~/lib/db';
import { paymentPageState } from '~/lib/signup/payment-handoff/http';

export const runtime = 'nodejs';

const PRIVATE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } as const;

/** GET /api/signup/l/:code/state — the payment page's facts. No live-view URL. */
export async function GET(
  _req: Request,
  context: { params: Promise<{ code: string }> },
): Promise<Response> {
  const { code } = await context.params;
  const state = await paymentPageState(db(), code, new Date());
  if (!state || 'error' in state) {
    return NextResponse.json({ error: 'gone' }, { status: 404, headers: PRIVATE });
  }
  return NextResponse.json(state, { headers: PRIVATE });
}
