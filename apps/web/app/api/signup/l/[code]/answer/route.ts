import { NextResponse } from 'next/server';
import { db } from '~/lib/db';
import { paymentPageAnswer } from '~/lib/signup/payment-handoff/http';

export const runtime = 'nodejs';

const PRIVATE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } as const;

/** POST /api/signup/l/:code/answer — { action: 'start' | 'exit' }. Same JSON as GET /state. */
export async function POST(
  req: Request,
  context: { params: Promise<{ code: string }> },
): Promise<Response> {
  const { code } = await context.params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'action' }, { status: 400, headers: PRIVATE });
  }
  const action =
    body && typeof body === 'object' && 'action' in body
      ? (body as { action: unknown }).action
      : null;
  const answered = await paymentPageAnswer(db(), code, action, new Date());
  if ('error' in answered && answered.error === 'action') {
    return NextResponse.json({ error: 'action' }, { status: 400, headers: PRIVATE });
  }
  if ('error' in answered) {
    return NextResponse.json({ error: 'gone' }, { status: 404, headers: PRIVATE });
  }
  return NextResponse.json(answered, { headers: PRIVATE });
}
