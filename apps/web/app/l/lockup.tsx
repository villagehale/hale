import styles from './lockup.module.css';
import { Wordmark } from './wordmark';

/**
 * The site header lockup: the honu tile (`apps/site/assets/hale-logo.jpeg`,
 * the same bytes as `public/connect/hale-logo.jpeg`) plus the drawn wordmark.
 */
export function HaleLockup({ tone = 'ink' }: { tone?: 'ink' | 'cream' }) {
  return (
    <div className={tone === 'cream' ? `${styles.lockup} ${styles.cream}` : styles.lockup}>
      <img className={styles.logo} src="/connect/hale-logo.jpeg" alt="" width={28} height={28} />
      <Wordmark />
    </div>
  );
}
