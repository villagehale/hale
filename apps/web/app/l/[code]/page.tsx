import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import type { Metadata } from 'next';
import { cache } from 'react';
import { haleTextsHref } from '~/lib/channel/connect/hale-texts-href';
import { db } from '~/lib/db';
import { providerCredentialsEnabled } from '~/lib/signup/credentials/flag';
import { CREDENTIAL_RETENTION_MS } from '~/lib/signup/credentials/store';
import { loginPurposeLine } from '~/lib/signup/login-link/page-copy';
import { lookupLoginLink } from '~/lib/signup/login-link/store';
import { paymentHandoffEnabled, paymentHandoffSwitchOn } from '~/lib/signup/payment-handoff/flag';
import { loginOrgName } from '~/lib/signup/plan/open-clock';
import { takeoverLinkEnabled } from '~/lib/signup/takeover/flag';
import { browserUsePhoneViewport, paymentHandoffPageEnabled } from './handoff-flags';
import { isPaymentHandoffPurpose, paymentHandoffShell, paymentShareText } from './payment/client';
import { PaymentHandoff } from './payment/screen';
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
 * only while TAKEOVER_LINK_ENABLED is on. A payment handoff answers only while
 * PAYMENT_HANDOFF_PAGE_ENABLED is on. Off, any of them is gone.
 */
const openLoginLink = cache(async (code: string) => {
  if (!process.env.DATABASE_URL) return null;
  const credentials = providerCredentialsEnabled();
  const takeover = takeoverLinkEnabled();
  const payment = paymentHandoffSwitchOn();
  if (!credentials && !takeover && !payment) return null;
  const looked = await lookupLoginLink(db(), code, new Date());
  if (!looked.ok) return null;
  if (isPaymentHandoffPurpose(looked.purpose)) {
    return paymentHandoffEnabled(looked.familyId) ? looked : null;
  }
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
  // The document title stays the host. A real code's first HTML has no class
  // facts yet, so the share card is the host too, never the portal sentence
  // and never a child's name (hard rule #1). Preview states fill the line
  // from the fixture.
  if (looked && isPaymentHandoffPurpose(looked.purpose)) {
    const title = looked.providerHost;
    const description = paymentShareText(paymentHandoffShell('ready', looked.providerHost));
    return {
      title: { absolute: title },
      description,
      robots: NO_INDEX,
      referrer: 'no-referrer',
      openGraph: {
        title: description,
        description,
        siteName: 'Hale',
        type: 'website',
        images: [{ url: `/l/${encodeURIComponent(code)}/card`, width: 1200, height: 630 }],
      },
      twitter: {
        card: 'summary_large_image',
        title: description,
        description,
        images: [`/l/${encodeURIComponent(code)}/card`],
      },
    };
  }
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
  if (isPaymentHandoffPurpose(looked.purpose)) {
    // The page flag is the UI. The backend flag above is what serves the card.
    // Off, this is the spent link, never the password vault (hard rule #1).
    if (!paymentHandoffPageEnabled()) return <GoneScreen />;
    // The child's name and the live view load after this paint, from GET /state and
    // POST /live. The page never asks for a card.
    return (
      <PaymentHandoff
        code={code}
        smsHref={haleTextsHref()}
        fallbackHost={looked.providerHost}
        initial={null}
      />
    );
  }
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
        phoneViewport={browserUsePhoneViewport()}
      />
    );
  }
  return (
    <ProviderLoginVault
      code={code}
      host={looked.providerHost}
      providerName={await loginProviderName(looked)}
      purpose={loginPurposeLine(looked.purpose)}
      retentionDays={Math.round(CREDENTIAL_RETENTION_MS / DAY_MS)}
      smsHref={haleTextsHref()}
    />
  );
}

/** The organization on the offer's registration URL, when the site config names one. */
async function loginProviderName(looked: {
  offerId: string | null;
  familyId: string;
  providerHost: string;
}): Promise<string | null> {
  if (!looked.offerId) return loginOrgName(null, looked.providerHost);
  const [offer] = await db()
    .select({ registrationUrl: schema.authorizedSignupOffers.registrationUrl })
    .from(schema.authorizedSignupOffers)
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, looked.offerId),
        eq(schema.authorizedSignupOffers.familyId, looked.familyId),
      ),
    )
    .limit(1);
  return loginOrgName(offer?.registrationUrl ?? null, looked.providerHost);
}
