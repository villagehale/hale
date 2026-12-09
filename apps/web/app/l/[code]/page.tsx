import type { Metadata } from 'next';
import { cache } from 'react';
import { haleTextsHref } from '~/lib/channel/connect/hale-texts-href';
import { db } from '~/lib/db';
import { providerCredentialsEnabled } from '~/lib/signup/credentials/flag';
import { CREDENTIAL_RETENTION_MS } from '~/lib/signup/credentials/store';
import { loginPurposeLine } from '~/lib/signup/login-link/page-copy';
import { lookupLoginLink } from '~/lib/signup/login-link/store';
import { paymentHandoffEnabled } from '~/lib/signup/payment-handoff/flag';
import { takeoverLinkEnabled } from '~/lib/signup/takeover/flag';
import { TakeoverScreen } from './takeover';
import { GoneScreen, ProviderLoginVault } from './vault';

export const dynamic = 'force-dynamic';

const DAY_MS = 24 * 60 * 60_000;
const NO_INDEX = { index: false, follow: false };

interface PageProps {
  params: Promise<{ code: string }>;
}

/**
 * One read per request: the link preview's metadata and the page see the same row. A saved-
 * login card answers only while PROVIDER_CREDENTIALS_ENABLED is on; a takeover card (VIL-718)
 * only while TAKEOVER_LINK_ENABLED is on. Off, either one is gone.
 */
const openLoginLink = cache(async (code: string) => {
  if (!process.env.DATABASE_URL) return null;
  const credentials = providerCredentialsEnabled();
  const takeover = takeoverLinkEnabled();
  const payment = paymentHandoffEnabled();
  if (!credentials && !takeover && !payment) return null;
  const looked = await lookupLoginLink(db(), code, new Date());
  if (!looked.ok) return null;
  if (looked.purpose?.kind === 'payment') return payment ? looked : null;
  const isTakeover = looked.purpose?.kind === 'takeover';
  return (isTakeover ? takeover : credentials) ? looked : null;
});

/**
 * The card in the thread is this page's preview, so its words are the ones the notice writer
 * wrote for it in the parent's language. Without them the title is the bare provider host and
 * there is no description: no fixed sentence reaches the thread. The URL is a bearer code, so
 * no page after this one is told it came from here.
 */
export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { code } = await params;
  const looked = await openLoginLink(code);
  const card = looked?.purpose?.card ?? null;
  const title = looked ? (card?.title ?? looked.providerHost) : 'Hale';
  const description = card?.description ?? null;
  return {
    title: { absolute: title },
    description,
    robots: NO_INDEX,
    referrer: 'no-referrer',
    openGraph: { title, description: description ?? undefined, siteName: 'Hale', type: 'website' },
    twitter: { card: 'summary', title, description: description ?? undefined },
  };
}

export default async function ProviderLoginPage({ params }: PageProps) {
  const { code } = await params;
  const looked = await openLoginLink(code);
  if (!looked) return <GoneScreen />;
  if (looked.purpose?.kind === 'payment') return <GoneScreen />;
  if (looked.purpose?.kind === 'takeover') {
    // VIL-718 · Hale's own browser on the provider's page, opened by a tap: never a login form,
    // so no saved password is ever on this page, and the live view is not in its HTML.
    return (
      <TakeoverScreen
        code={code}
        host={looked.providerHost}
        title={looked.purpose.card?.title ?? null}
        description={looked.purpose.card?.description ?? null}
        smsHref={haleTextsHref()}
      />
    );
  }
  return (
    <ProviderLoginVault
      code={code}
      host={looked.providerHost}
      purpose={loginPurposeLine(looked.purpose)}
      retentionDays={Math.round(CREDENTIAL_RETENTION_MS / DAY_MS)}
      smsHref={haleTextsHref()}
    />
  );
}
