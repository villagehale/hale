import { db } from '~/lib/db';
import { lookupLoginLink } from '~/lib/signup/login-link/store';
import { paymentHandoffPageEnabled } from '../handoff-flags';
import {
  isPaymentHandoffPurpose,
  parsePaymentHandoff,
  paymentHandoffShell,
} from '../payment/client';
import { renderPaymentCard } from '../payment/og-card';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The link-preview image for a payment /l code. It is not the page HTML: the
 * document title stays the provider host, and this image is a separate response.
 * A miss on the state route still returns a card with the host and no child.
 */
export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  if (!paymentHandoffPageEnabled() || !process.env.DATABASE_URL) {
    return new Response(null, { status: 404 });
  }
  const { code } = await params;
  const looked = await lookupLoginLink(db(), code, new Date());
  if (!looked.ok || !isPaymentHandoffPurpose(looked.purpose)) {
    return new Response(null, { status: 404 });
  }
  let view = paymentHandoffShell('ready', looked.providerHost);
  try {
    const url = new URL(`/api/signup/l/${encodeURIComponent(code)}/state`, request.url);
    const response = await fetch(url, { cache: 'no-store' });
    if (response.ok) {
      const parsed = parsePaymentHandoff(await response.json());
      if (parsed) view = parsed;
    }
  } catch {
    // The state route belongs to the signup backend. The host card still answers.
  }
  return renderPaymentCard(view);
}
