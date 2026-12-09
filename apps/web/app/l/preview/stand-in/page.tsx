import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { paymentPreviewAllowed } from '../../[code]/handoff-flags';
import { paymentPreviewFixture } from '../../[code]/payment/client';
import { HaleLockup } from '../../lockup';
import styles from './stand-in.module.css';

export const dynamic = 'force-dynamic';

const STAND_IN = paymentPreviewFixture('ready');

export const metadata: Metadata = {
  title: { absolute: STAND_IN?.provider ?? 'Hale' },
  robots: { index: false, follow: false },
};

/**
 * The lockup is for the stand-in as its own page. Inside paying or takeover
 * the parent already has one, and the request arrives as an iframe.
 */
export function standInShowsLockup(secFetchDest: string | null): boolean {
  return secFetchDest?.toLowerCase() !== 'iframe';
}

/**
 * A layout stand-in for the provider page inside the live-view iframe.
 * It has no fields. The parent pays on the provider's own page, never here.
 */
export default async function PaymentStandInPage() {
  if (!paymentPreviewAllowed()) notFound();
  const dest = (await headers()).get('sec-fetch-dest');
  return (
    <main className={styles.page}>
      {standInShowsLockup(dest) ? (
        <div className={styles.brand}>
          <HaleLockup />
        </div>
      ) : null}
      <p className={styles.banner}>{STAND_IN?.provider}</p>
      <div className={styles.body}>
        <h1>Preschool swim</h1>
        <p className={styles.line}>{STAND_IN?.child}</p>
        <p className={styles.amount}>{STAND_IN?.price}</p>
        <p className={styles.slot}>
          The town&apos;s payment form opens here. Card, postal code, and Apple Pay stay on this
          page.
        </p>
      </div>
    </main>
  );
}
