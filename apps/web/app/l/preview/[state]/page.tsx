import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { paymentPreviewAllowed } from '../../[code]/handoff-flags';
import { previewStandInSrc } from '../../[code]/live-frame';
import { paymentPreviewFixture } from '../../[code]/payment/client';
import { paymentOgTitle } from '../../[code]/payment/og-card';
import { PaymentHandoff } from '../../[code]/payment/screen';
import { TakeoverScreen } from '../../[code]/takeover';

export const dynamic = 'force-dynamic';

const NO_INDEX = { index: false, follow: false };

export async function generateMetadata({
  params,
}: {
  params: Promise<{ state: string }>;
}): Promise<Metadata> {
  const { state } = await params;
  const view = paymentPreviewAllowed() ? paymentPreviewFixture(state) : null;
  return {
    title: { absolute: view ? paymentOgTitle(view) : 'Hale' },
    robots: NO_INDEX,
    referrer: 'no-referrer',
  };
}

/**
 * Stub states for Preview review. Production never renders these, even when
 * the page flag is on. The fixture child is not a real family.
 */
export default async function PaymentPreviewPage({
  params,
}: {
  params: Promise<{ state: string }>;
}) {
  if (!paymentPreviewAllowed()) notFound();
  const { state } = await params;
  if (state === 'takeover') {
    return (
      <TakeoverScreen
        code="preview"
        host="haltonhills.perfectmind.com"
        title="Sign in to Halton Hills"
        description="Preschool swim"
        smsHref="sms:+14165550100"
        phoneViewport
        initialLiveUrl={previewStandInSrc()}
        allowPreviewSrc
      />
    );
  }
  const view = paymentPreviewFixture(state);
  if (!view) notFound();
  return (
    <PaymentHandoff
      code="preview"
      smsHref="sms:+14165550100"
      fallbackHost={view.providerHost}
      initial={view}
      preview
      liveSrc={state === 'paying' ? previewStandInSrc() : null}
    />
  );
}
