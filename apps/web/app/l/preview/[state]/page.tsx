import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { paymentPreviewAllowed } from '../../[code]/handoff-flags';
import { previewStandInSrc } from '../../[code]/live-frame';
import { paymentPreviewFixture, paymentShareText } from '../../[code]/payment/client';
import { PaymentHandoff } from '../../[code]/payment/screen';
import { TakeoverDoneScreen, TakeoverScreen } from '../../[code]/takeover';
import { GoneScreen } from '../../[code]/vault';

export const dynamic = 'force-dynamic';

const NO_INDEX = { index: false, follow: false };

export async function generateMetadata({
  params,
}: {
  params: Promise<{ state: string }>;
}): Promise<Metadata> {
  const { state } = await params;
  const view = paymentPreviewAllowed() ? paymentPreviewFixture(state) : null;
  const text = view ? paymentShareText(view) : 'Hale';
  return {
    title: { absolute: text },
    description: text,
    robots: NO_INDEX,
    referrer: 'no-referrer',
    openGraph: { title: text, description: text, siteName: 'Hale', type: 'website' },
    twitter: { card: 'summary_large_image', title: text, description: text },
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
  if (state === 'opening') {
    return (
      <TakeoverScreen
        code="preview"
        host="haltonhills.perfectmind.com"
        title="Sign in to Halton Hills"
        description="Preschool swim"
        smsHref="sms:+14165550100"
        phoneViewport
      />
    );
  }
  if (state === 'done') {
    return <TakeoverDoneScreen smsHref="sms:+14165550100" />;
  }
  if (state === 'gone') return <GoneScreen />;
  if (state === 'left') {
    const paying = paymentPreviewFixture('paying');
    if (!paying) notFound();
    return (
      <PaymentHandoff
        code="preview"
        smsHref="sms:+14165550100"
        fallbackHost={paying.providerHost}
        initial={paying}
        preview
        startLeft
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
