import { notFound } from 'next/navigation';
import { paymentPreviewAllowed } from '../../[code]/handoff-flags';
import { paymentPreviewFixture } from '../../[code]/payment/client';
import { renderPaymentCard } from '../../[code]/payment/og-card';

export const runtime = 'nodejs';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'Hale';

/** Preview-only link cards. Production never renders these. */
export default async function Image({ params }: { params: Promise<{ state: string }> }) {
  if (!paymentPreviewAllowed()) notFound();
  const { state } = await params;
  const view = paymentPreviewFixture(state);
  if (!view) notFound();
  return renderPaymentCard(view);
}
