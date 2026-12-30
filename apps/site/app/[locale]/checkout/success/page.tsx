import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { cache } from 'react';
import { CheckoutState } from '~/components/checkout/checkout-state';
import {
  PricingCheckoutVerify,
  type PricingVerifyCopy,
} from '~/components/checkout/pricing-verify';
import { GooglePurchaseConversion } from '~/components/google-purchase-conversion';
import { LandingCta } from '~/components/landing-cta';
import { MetaPurchaseConversion } from '~/components/meta-purchase-conversion';
import { PricingHeroCopy } from '~/components/redesign/pricing';
import { ShoreArt } from '~/components/redesign/shore-hero';
import { tx } from '~/components/redesign/tx';
import { SiteFooter } from '~/components/site-footer';
import { SiteHeader } from '~/components/site-header';
import { assertLocale } from '~/i18n/known-locale';
import { absolutePageUrl } from '~/i18n/metadata';
import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { APP_URL } from '~/lib/app-url';
import {
  type CheckoutTarget,
  type HeldCheckout,
  heldCheckout,
  presentedProof,
} from '~/lib/billing/checkout-cookie';
import {
  type CheckoutSuccessView,
  checkoutRefFromSearch,
  checkoutViewForPage,
  conversionsApiEnabled,
  fetchCheckoutSessionFacts,
  googleAdsConversionSendTo,
  googlePurchaseFromPaidSession,
  metaPixelIdsFromEnv,
  metaPurchaseFromPaidSession,
  paidPlanName,
} from '~/lib/billing/checkout-success';
import { PAID_PLANS_LINE } from '~/lib/billing/plain-price';
import { type PricingCheckoutOpen, openPricingCheckout } from '~/lib/billing/pricing-checkout-open';
import { sitePriceSurface } from '~/lib/billing/site-price-surface';
import { visitorCheckoutCurrency } from '~/lib/billing/visitor-currency';
import { type Platform, platformFromUa } from '~/lib/chooser';
import { openSitePlanV2 } from '~/lib/flags/plan-v2';
import { intakePrefill } from '~/lib/intake-prefill';
import { requestHolidayPromo } from '~/lib/promo/server';
import { PLUS_SIGNUP_LINE, REFUND_EMAIL } from '~/lib/site/narrative';
import { shareCardImage, shareQueryForRequest } from '~/lib/site/share-cards';
import { buildSmsHref, readSmsNumber } from '~/lib/text-entry';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{
    checkout_ref?: string | string[];
    value?: string | string[];
    currency?: string | string[];
  }>;
}

const successCopyStyle = { fontFamily: 'var(--font-ui)', color: 'var(--navy)' } as const;

const CONFIRMED_PURCHASE_STATES: ReadonlySet<CheckoutSuccessView['state']> = new Set([
  'plan_active',
  'upgraded',
  'new_visitor',
]);

/** One hale-web read per request: the metadata and the page share it, and no visitor does. */
const readFacts = cache(fetchCheckoutSessionFacts);

async function checkoutOfThisBrowser(ref: string | null): Promise<HeldCheckout | null> {
  return ref ? heldCheckout(ref, (await cookies()).toString()) : null;
}

async function requestPlatform(): Promise<Platform> {
  try {
    return platformFromUa((await headers()).get('user-agent'));
  } catch {
    // Unit renders have no request. Same as a missing header.
    return 'unknown';
  }
}

/**
 * With the browser's proof this sends the code; without it hale-web sends nothing. A
 * browser that kept no cookie has only the ref, and may still name the phone it paid with.
 */
async function openedCheckout(
  ref: string | null,
  held: HeldCheckout | null,
  paid: boolean,
): Promise<PricingCheckoutOpen | null> {
  let target: CheckoutTarget | null = ref && !held ? { ref } : null;
  if (held && paid) target = { sessionId: held.sessionId, proof: presentedProof(held) };
  return target ? openPricingCheckout(target) : null;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'CheckoutSuccess');
  const search = (await searchParams) ?? {};
  const held = await checkoutOfThisBrowser(checkoutRefFromSearch(search));
  const facts = held ? await readFacts(held.sessionId, presentedProof(held)) : null;
  const view = checkoutViewForPage(held?.sessionId ?? null, facts);
  const purchased = view ? CONFIRMED_PURCHASE_STATES.has(view.state) : facts?.paid === true;
  const plan = await openSitePlanV2();
  const title = plan.hold('site-meta', purchased ? t('metaTitle') : t('unpaidTitle'));
  const image = shareCardImage('checkout', await shareQueryForRequest(locale, search, purchased));
  return {
    title,
    robots: { index: false, follow: false },
    alternates: { canonical: localeHref(locale, '/checkout/success') },
    openGraph: {
      title,
      url: absolutePageUrl(locale, '/checkout/success'),
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, images: [image] },
  };
}

export default async function CheckoutSuccessPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'CheckoutSuccess');
  const search = (await searchParams) ?? {};
  const ref = checkoutRefFromSearch(search);
  const held = await checkoutOfThisBrowser(ref);
  const facts = held ? await readFacts(held.sessionId, presentedProof(held)) : null;
  const paid = facts?.paid === true;
  const planName = paidPlanName(facts);
  const conversionsEnabled = conversionsApiEnabled();
  const purchase = facts?.proven ? facts : null;
  const googlePurchase = purchase
    ? googlePurchaseFromPaidSession({
        facts: purchase,
        conversionsEnabled,
        sendTo: googleAdsConversionSendTo(),
      })
    : null;
  const metaPixelIds = metaPixelIdsFromEnv();
  const metaPurchase = purchase
    ? metaPurchaseFromPaidSession({
        facts: purchase,
        conversionsEnabled,
        pixelId: metaPixelIds.length > 0 ? metaPixelIds.join(',') : null,
      })
    : null;
  const smsNumber = readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER);
  const textHref = smsNumber ? buildSmsHref(smsNumber, null, intakePrefill(locale)) : null;
  const opened = await openedCheckout(ref, held, paid);
  const direct =
    opened?.direct === true
      ? opened
      : facts?.direct === true
        ? {
            direct: true as const,
            bound: false,
            phone: null,
            tier: facts.tier,
            status: 'send_failed',
          }
        : null;
  const view = direct ? null : checkoutViewForPage(held?.sessionId ?? null, facts);
  const platform = view ? await requestPlatform() : 'unknown';
  const promo = await requestHolidayPromo(locale, search);
  const currency = (await visitorCheckoutCurrency()) ?? 'CAD';
  const plan = await openSitePlanV2();
  const priceSurface = plan.hold('pricing', sitePriceSurface());
  const plansLine = plan.hold('checkout-skus', PAID_PLANS_LINE);
  const familySale = priceSurface === 'family';
  const member = plan.hold('member', {
    plus: t('memberPlus'),
    max: familySale ? t('memberFamily') : t('memberMax'),
  });
  const verifyToday: PricingVerifyCopy = {
    memberPlus: member.plus,
    memberMax: member.max,
    welcomePlus: t('welcomePlus'),
    welcomeMax: familySale ? t('welcomeFamily') : t('welcomeMax'),
    priceLocked: t('priceLocked'),
    verifyPrompt: t('verifyPrompt'),
    sayHi: t('sayHi'),
    inPlus: t('inPlus'),
    inMax: familySale ? t('inFamily') : t('inMax'),
    knowsTitle: tx(locale, 'Knows your family'),
    knowsLine: t('knowsLine'),
    findsTitle: tx(locale, 'Finds what fits'),
    findsLine: t('findsLine'),
    chatTitle: tx(locale, 'Runs the group chat'),
    chatLine: t('chatLine'),
    spotTitle: tx(locale, 'Gets the spot'),
    spotLine: tx(locale, PLUS_SIGNUP_LINE),
    maxEverything: tx(locale, 'Everything in Plus'),
    maxLimits: tx(locale, 'Searches deeper and watches more spots and signups at once.'),
    refund: t.raw('refund'),
    codeSent: t('codeSent'),
    phoneLabel: t('phoneLabel'),
    codeLabel: t('codeLabel'),
    resend: t('resend'),
    editNumber: t('editNumber'),
    saveNumber: t('saveNumber'),
    wrongCode: t('wrongCode'),
    expired: t('expired'),
    locked: t('locked'),
    limited: t('limited'),
    cooldown: t('cooldown'),
    notSent: t('notSent'),
    phoneInvalid: t('phoneInvalid'),
    confirm: t('confirm'),
    paymentEnded: t('paymentEnded'),
    alreadyOnPlan: t('alreadyOnPlan'),
    textHale: t('textHale'),
  };
  const verify = plan.hold('success', verifyToday);
  const words = plan.hold('success', {
    heading: t('heading'),
    unpaidHeading: t('unpaidHeading'),
    lede: t('lede'),
    unpaidLede: t('unpaidLede'),
    continue: t('continue'),
    textHale: t('textHale'),
    plan: planName ? t('plan', { plan: planName }) : '',
  });

  return (
    <>
      <SiteHeader locale={locale} />
      <div className="rd checkout-band">
        <div className="stage sp-stage" aria-hidden="true">
          <ShoreArt />
          <div className="sp-hero">
            <div className="checkout-sizer">
              <PricingHeroCopy
                locale={locale}
                promo={promo}
                priceSurface={priceSurface}
                paidPlansLine={plansLine}
                currency={currency}
                decorative
              />
            </div>
          </div>
        </div>
        <main id="main" className="checkout-over">
          {direct && ref ? (
            <PricingCheckoutVerify
              checkoutRef={ref}
              initialPhone={direct.phone}
              initialStatus={direct.status}
              initialBound={direct.bound}
              tier={direct.tier}
              locale={locale}
              smsNumber={smsNumber ?? ''}
              prefill={intakePrefill(locale)}
              refundEmail={REFUND_EMAIL}
              copy={verify}
              familySale={familySale}
            />
          ) : view ? (
            <div className="sp-grid">
              <div className="hs-glass sp-card sp-aside">
                <CheckoutState
                  view={view}
                  locale={locale}
                  checkoutRef={held ? ref : null}
                  smsNumber={smsNumber}
                  platform={platform}
                />
              </div>
            </div>
          ) : (
            <div className="sp-grid">
              <div className="hs-glass sp-card sp-aside">
                <h1 className="hs-h2">{paid ? words.heading : words.unpaidHeading}</h1>
                {paid ? (
                  <>
                    {planName ? (
                      <p className="hs-p" style={successCopyStyle}>
                        {words.plan}
                      </p>
                    ) : null}
                    <p className="hs-p" style={successCopyStyle}>
                      {words.lede}
                    </p>
                    <p className="hs-p" style={successCopyStyle}>
                      {textHref ? (
                        <LandingCta
                          event="cta_text_click"
                          placement="checkout_success"
                          channel="sms"
                          href={textHref}
                        >
                          {words.textHale}
                        </LandingCta>
                      ) : null}
                      {textHref ? ' · ' : null}
                      <a href={`${APP_URL}/settings#billing`}>{words.continue}</a>
                    </p>
                  </>
                ) : (
                  <p className="hs-p" style={successCopyStyle}>
                    {words.unpaidLede} <a href={`${APP_URL}/settings#billing`}>{words.continue}</a>
                  </p>
                )}
              </div>
            </div>
          )}
        </main>
      </div>
      <SiteFooter locale={locale} />
      {googlePurchase ? <GooglePurchaseConversion {...googlePurchase} /> : null}
      {metaPurchase ? <MetaPurchaseConversion {...metaPurchase} /> : null}
    </>
  );
}
