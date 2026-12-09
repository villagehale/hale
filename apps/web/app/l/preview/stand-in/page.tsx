import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { paymentPreviewAllowed } from '../../[code]/handoff-flags';
import styles from './stand-in.module.css';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { absolute: 'Halton Hills Recreation' },
  robots: { index: false, follow: false },
};

/**
 * A layout stand-in for the provider page inside the live-view iframe.
 * It has no fields. The parent pays on the provider's own page, never here.
 */
export default function PaymentStandInPage() {
  if (!paymentPreviewAllowed()) notFound();
  return (
    <main className={styles.page}>
      <p className={styles.banner}>Halton Hills Recreation</p>
      <div className={styles.body}>
        <h1>Preschool swim</h1>
        <p className={styles.line}>{'{kid}'}</p>
        <p className={styles.amount}>$98</p>
        <p className={styles.slot}>
          The town&apos;s payment form opens here. Card, postal code, and Apple Pay stay on this
          page.
        </p>
      </div>
    </main>
  );
}
