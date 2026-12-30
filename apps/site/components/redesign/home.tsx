import { FAMILY_PRICE_DISPLAY, type BillingCurrency } from '@hale/types';
import {
  PAID_PLANS_LINE,
  familyAnnualLabel,
  familyCloseSentence,
  familyMonthlyLabel,
  familyPriceSentence,
  familyPriceStartSentence,
  familyYearlyAnswer,
  maxAnnualLabel,
  orAnnualLabel,
  paidPlansYearlyAnswer,
  plusAnnualLabel,
  plusCloseSentence,
  plusMonthlyLabel,
  plusPriceSentence,
  plusPriceStartSentence,
} from '~/lib/billing/plain-price';
import {
  H1_BRUSH,
  H1_LEAD,
  HERO_SUB,
  SIGNUP_ANSWER,
} from '~/lib/site/narrative';
import type { Locale } from '~/i18n/routing';
import { Phrase, tx } from './tx';
import { SiteFooter } from '~/components/site-footer';
import { SiteHeader } from '~/components/site-header';
import type { SitePriceSurface } from '~/lib/billing/site-price-surface';
import { logoSrc, shoreSrc } from './assets';
import { ChatGallery } from './chat-gallery';
import { FaqDeepLink } from './faq-deeplink';
import { FaqItem } from './faq-item';
import { groupChatSlides } from './group-chats';
import { HomeMotion } from './home-motion';
import { HaleHead, ImBack, ImCompose, OneStamp } from './imessage-ui';
import { TypingBubble } from './phone-chat';
import { TextDoor } from './text-door';
import { BlackFridayBanner } from '~/components/promo/black-friday-banner';
import { BlackFridaySticky } from '~/components/promo/black-friday-sticky';
import { FoundingCheckoutLink } from '~/components/promo/founding-checkout-link';
import { PromoBanner, PromoFaqItems, PromoSection, PromoStickyCta, TierSalePrice } from '~/components/promo/holiday-promo';
import {
  type BlackFridayOffer,
  blackFridayCloseHeadline,
  blackFridayMaxHeadline,
  blackFridayPlanButton,
  blackFridayRefundLine,
  blackFridayRenewalCopy,
  blackFridayYearlyNote,
} from '~/lib/promo/black-friday';
import type { HolidayPromo } from '~/lib/promo/holiday';
import { holidayCloseSub, holidayMaxFor } from '~/lib/promo/promo-copy';
import { localeHref } from '~/i18n/navigation';
import { heroBrush } from '~/lib/site/display-fonts';
import { LandingScrollAnalytics } from '~/components/landing-scroll-analytics';

/** Monday through Sunday, one letter, in the hero calendar. */
const HERO_DOW: Record<Locale, readonly string[]> = {
  en: ['M', 'T', 'W', 'T', 'F', 'S', 'S'],
  fr: ['L', 'M', 'M', 'J', 'V', 'S', 'D'],
  zh: ['一', '二', '三', '四', '五', '六', '日'],
};

function heroDow(locale: Locale, index: number): string {
  return HERO_DOW[locale][index] ?? '';
}

export function RedesignHome({
  locale,
  smsNumber,
  prefill,
  source = null,
  promo = null,
  blackFriday = null,
  priceSurface = 'legacy',
  paidPlansLine = PAID_PLANS_LINE,
  heroSub = HERO_SUB,
  currency = 'CAD',
}: {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  /** A `?s=` code the page already validated. */
  source?: string | null;
  /** The holiday founding promo for this request, or null when it is off. */
  promo?: HolidayPromo | null;
  /** One-day price. Null outside the window, and the current promo stays. */
  blackFriday?: BlackFridayOffer | null;
  priceSurface?: SitePriceSurface;
  /** Checkout-sku sentence. Defaults to today's line. */
  paidPlansLine?: string;
  /** Hero sub. Defaults to today's line. */
  heroSub?: string;
  currency?: BillingCurrency;
}) {
  const t = (s: string) => tx(locale, s);
  const mode = 'chooser' as const;
  const family = priceSurface === 'family';
  const list = priceSurface === 'list' || family;
  const yearlyOnly = locale === 'fr' || locale === 'zh';
  const renewal = blackFriday
    ? `${blackFridayRenewalCopy(locale, blackFriday.plus?.saleLabel ?? null, blackFriday.max?.saleLabel ?? null)} ${blackFridayRefundLine(locale)}`
    : null;
  
  return (
    <>
      {blackFriday ? <BlackFridayBanner offer={blackFriday} locale={locale} /> : promo ? <PromoBanner promo={promo} locale={locale} /> : null}
      <SiteHeader locale={locale} source={source} />
      <LandingScrollAnalytics />
      <div className="rd">
        <FaqDeepLink />

<div className="stage">
<img className="shore-art" src={shoreSrc} alt="" aria-hidden="true" />
<span className="shore-drift sky" aria-hidden="true" />
<span className="shore-drift sea" aria-hidden="true" />
<span className="shore-scrim" aria-hidden="true" />



<main id="main" className="hero">
  <div className="grid">
    <section className="copy">
      <h1 className={locale === "fr" ? "h1-fr" : undefined}>
        <span className={`h1-lead ${heroBrush.className}`}>{t(H1_LEAD)}</span>
        <span className={`h1-name ${heroBrush.className}`}>{t(H1_BRUSH)}</span>
      </h1>
      <p className="sub">{t(heroSub)}</p>
      <div className="cta-row">
        <TextDoor className="btn btn-hero" placement="hero" locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source}>
          <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M10 2.75c4.28 0 7.75 2.86 7.75 6.38 0 3.53-3.47 6.38-7.75 6.38-.86 0-1.69-.11-2.46-.33L3.6 16.9a.4.4 0 0 1-.56-.46l.83-2.97C2.88 12.36 2.25 10.8 2.25 9.13c0-3.52 3.47-6.38 7.75-6.38Z" /></svg>
          {t("Text Hale")}
        </TextDoor>
        <a className="rd-textlink" href="#group-chats"><span>{t("See how it works")}</span>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7h8M7.5 3.5 11 7l-3.5 3.5" /></svg>
        </a>
        {/* Phones only: the header's Pricing link is hidden there (redesign.css). Counted as homepage_pricing_click, placement hero_pricing. */}
        <a className="rd-textlink hero-pricing" href={localeHref(locale, "/pricing")} data-cta-placement="hero_pricing"><span>{t("See pricing")}</span>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7h8M7.5 3.5 11 7l-3.5 3.5" /></svg>
        </a>
      </div>
      <ul className="loop glass-ring" aria-label={t("What Hale does")}>
        <li>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8.75" cy="8.75" r="5.25" /><path d="m12.75 12.75 4 4" /></svg>
          <b>{t("Knows the family")}</b><small>{t("Their ages and week")}</small>
        </li>
        <li>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.75 10S4.75 4.5 10 4.5 18.25 10 18.25 10 15.25 15.5 10 15.5 1.75 10 1.75 10Z" /><circle cx="10" cy="10" r="2.5" /></svg>
          <b>{t("Finds a good fit")}</b><small>{t("Near them, by age")}</small>
        </li>
        <li>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 2.75a4.75 4.75 0 0 0-4.75 4.75v3L3.75 13h12.5l-1.5-2.5v-3A4.75 4.75 0 0 0 10 2.75Z" /><path d="M8.25 16a1.85 1.85 0 0 0 3.5 0" /></svg>
          <b>{t("Gets a spot")}</b><small>{t("With your ok")}</small>
        </li>
        <li>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3c4.4 0 7.5 2.7 7.5 6s-3.1 6-7.5 6c-.8 0-1.6-.1-2.3-.3L3.5 16.5l1.1-3.1C3.3 12.3 2.5 10.7 2.5 9 2.5 5.7 5.6 3 10 3Z" /><path d="M7.5 10.25c.6.75 1.5 1.15 2.5 1.15s1.9-.4 2.5-1.15" /></svg>
          <b>{t("Runs group chats")}</b><small>{t("With families")}</small>
        </li>
      </ul>
    </section>

    <div className="visual-col">
      <div className="visual-fit">
      <div className="visual" data-motion-scene="hero" aria-label={t("Example: a family calendar and a text with Hale.")}>

        <article className="cal">
          <div className="cal-head">
            <div>
              <div className="cal-title">{t("This week")}</div>
            </div>
            <div className="kids"><span className="kid">Maya, 6</span><span className="kid">Leo, 3</span></div>
          </div>

          <div className="week">
            <div className="day today"><span className="dow">{heroDow(locale, 0)}</span><span className="num">12</span><span className="dot" /></div>
            <div className="day"><span className="dow">{heroDow(locale, 1)}</span><span className="num">13</span><span className="dot amber" /></div>
            <div className="day"><span className="dow">{heroDow(locale, 2)}</span><span className="num">14</span><span className="dot ink" /></div>
            <div className="day"><span className="dow">{heroDow(locale, 3)}</span><span className="num">15</span><span className="dot ink" /></div>
            <div className="day"><span className="dow">{heroDow(locale, 4)}</span><span className="num">16</span><span className="dot" /></div>
            <div className="day"><span className="dow">{heroDow(locale, 5)}</span><span className="num">17</span><span className="dot amber" /></div>
            <div className="day"><span className="dow">{heroDow(locale, 6)}</span><span className="num">18</span><span className="dot" /></div>
          </div>

          <div className="agenda">
            <div className="ev">
              <div className="d"><b>{t("TUE")}</b><span>13</span></div>
              <div>
                <div className="t">{t("Toddler swim")}</div>
                <div className="m">Leo <i /> <span className="mono">{t("10:00 AM")}</span></div>
              </div>
            </div>
            <div className="ev">
              <div className="d"><b>{t("WED")}</b><span>14</span></div>
              <div>
                <div className="t">{t("Library playgroup")}</div>
                <div className="m">Leo <i /> <span className="mono">{t("9:30 AM")}</span></div>
              </div>
            </div>
            <div className="ev">
              <div className="d"><b>{t("THU")}</b><span>15</span></div>
              <div>
                <div className="t">{t("Leo’s soccer")}</div>
                <div className="m">Leo <i /> <span className="mono">{t("5:30 PM")}</span></div>
              </div>
            </div>
            <div className="ev new" data-motion-step="2.5">
              <div className="d"><b>{t("SAT")}</b><span>17</span></div>
              <div>
                <div className="t">{t("Winter swim")}</div>
                <div className="m">Leo <i /> <span className="mono">{t("10:00 AM")}</span></div>
                <div className="m" data-motion-step="3.2">{t("Just signed up")}</div>
              </div>
            </div>
          </div>

          <div className="cal-foot" data-motion-step="4">
            <div className="avs"><span className="av a">A</span><span className="av b">S</span></div>
            {t("Shared with your co-parent")}
          </div>
        </article>

        <div className="phone">
          <div className="screen im-screen">
            <div className="island" />
            <div className="status">
              <span>9:41</span>
              <span className="icons">
                <svg width="15" height="10" viewBox="0 0 17 11" fill="currentColor" aria-hidden="true"><rect x="0" y="7" width="3" height="4" rx="0.8" /><rect x="4.5" y="5" width="3" height="6" rx="0.8" /><rect x="9" y="2.5" width="3" height="8.5" rx="0.8" /><rect x="13.5" y="0" width="3" height="11" rx="0.8" /></svg>
                <svg width="14" height="10" viewBox="0 0 15 11" fill="currentColor" aria-hidden="true"><path d="M7.5 2.2c2.1 0 4 .8 5.4 2.1l1.1-1.1A9.2 9.2 0 0 0 7.5.6 9.2 9.2 0 0 0 1 3.2l1.1 1.1a7.7 7.7 0 0 1 5.4-2.1Zm0 3.1c1.2 0 2.4.5 3.2 1.3l1.1-1.1A6.2 6.2 0 0 0 7.5 3.7c-1.7 0-3.2.7-4.3 1.8l1.1 1.1c.8-.8 2-1.3 3.2-1.3Zm0 3.1c-.4 0-.8.2-1.1.5L7.5 10l1.1-1.1a1.6 1.6 0 0 0-1.1-.5Z" /></svg>
                <svg width="22" height="11" viewBox="0 0 25 12" aria-hidden="true"><rect x="0.5" y="0.5" width="21" height="11" rx="3.2" fill="none" stroke="currentColor" strokeOpacity="0.35" /><rect x="2" y="2" width="16" height="8" rx="2" fill="currentColor" /><path d="M23 4v4c.8-.3 1.3-1.1 1.3-2S23.8 4.3 23 4Z" fill="currentColor" fillOpacity="0.4" /></svg>
              </span>
            </div>
            <div className="im-phone-head">
              <ImBack />
              <span className="im-head-av"><img src={logoSrc} alt="" /></span>
              <span className="im-name">Hale</span>
            </div>
            <div className="im-thread im-phone-thread">
              <div className="im-run group">
                <img className="im-pic" src={logoSrc} alt="" />
                <div className="im-b in tail">{t("Winter swim opens Tue. Sat 10am fits Leo’s level. Want me to sign him up?")}</div>
              </div>
              <div className="im-run out" data-motion-step="0.6"><div className="im-b out tail">{t("yes")}</div></div>
              <div className="im-run group" data-motion-step="1.6"><img className="im-pic" src={logoSrc} alt="" /><TypingBubble /><div className="im-b in tail">{t("Done, he’s in. Tap to pay $84 →")}</div></div>
            </div>
            <ImCompose />
            <div className="home"><i /></div>
          </div>
        </div>

      </div>
      </div>
      <HomeMotion />
    </div>
  </div>
</main>
</div>
<div className="hs-page">
{promo ? <PromoSection promo={promo} todayPlus={blackFriday?.plus} todayMax={blackFriday?.max} checkoutQuery={blackFriday?.checkoutQuery ?? ''} cyberMonday={blackFriday != null} locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source} /> : null}
<section className="hs hs-wash-a" id="group-chats">
 <div className="hs-wrap">
  <div className="hs-head">
   <p className="hs-eyebrow">{t("In your group chats")}</p>
   <h2 className="hs-h2">{t('From \u201cwe should\u201d to \u201cwe\u2019re in.\u201d')}</h2>
   <p className="hs-lede">{t("Ask in the chat. Hale answers in a line or two, keeps track of what you decided, then goes quiet.")}</p>
  </div>
  <div className="hs-chats hs-chats-static">{groupChatSlides(locale, false)}</div>
  <ChatGallery
    labels={{
      carousel: t("Family group chat examples"),
      instructions: t("Swipe or use arrow keys to change the group chat example"),
      previous: t("Previous group chat"),
      next: t("Next group chat"),
      slide: t("Example {index} of {count}"),
    }}
  >
    {groupChatSlides(locale, true)}
  </ChatGallery>
  <div className="hs-solo">
   <div className="hs-solo-l"><span className="hs-solo-ic"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><path d="M10 3.5c3.9 0 7 2.6 7 5.8s-3.1 5.8-7 5.8c-.8 0-1.5-.1-2.2-.3L4.3 16.3l1-2.9C4 12.4 3 10.9 3 9.3 3 6.1 6.1 3.5 10 3.5z" /></svg></span><p className="hs-p"><b>{t("Not in a group?")}</b> {t("Text Hale on your own. It knows your family, just the two of you now.")}</p></div>
   <TextDoor className="btn btn-hero" placement="home_solo" locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source}><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M8 2.5c3.3 0 6 2.2 6 4.9s-2.7 4.9-6 4.9c-.7 0-1.3-.1-1.9-.2L3 13.5l.9-2.5C2.7 10.1 2 8.8 2 7.4 2 4.7 4.7 2.5 8 2.5z" /></svg>{t("Text Hale")}</TextDoor>
  </div>
 </div>
</section>
<section className="hs hs-shore" id="the-year">
 <img className="hs-shore-art" src={shoreSrc} alt="" aria-hidden="true" />
 <span className="shore-drift sea hs-shore-sea" aria-hidden="true" />
 <span className="hs-shore-scrim" aria-hidden="true" />
 <div className="hs-wrap">
  <div className="hs-head hs-glow">
   <p className="hs-eyebrow">{t("In the thread already")}</p>
   <h2 className="hs-h2">{t("It finds it, signs them up, and sorts it out.")}</h2>
   <p className="hs-lede">{t("The same job, all year, in the thread you already have.")}</p>
  </div>
  <div className="hs-beats">
   <div className="hs-beat hs-glass">
    <p className="hs-when">{t("Any week")}</p>
    <h3 className="hs-h3">{t("Finds what fits near you now")}</h3>
    <p className="hs-p">{t("Swim, camps, drop-ins, the library down the street. Picked for their ages, from the places that run them.")}</p>
    <div className="hs-art"><div className="im-screen" data-motion-scene="chat">
     <HaleHead />
     <div className="im-thread">
      <OneStamp today={t("Today")} time={t("9:41 AM")} />
      <div className="im-run" data-motion-step="0.6"><TypingBubble /><div className="im-b in tail">{t("Here’s what’s on near you this week:\n1. Parent & tot swim (ages 2–4), Sat 9:15 a.m.\n2. Library storytime (ages 2–5), Tue 10:30 a.m.\n3. Little movers (ages 2–5), winter times not posted yet")}</div></div>
     </div>
    </div></div>
   </div>
   <div className="hs-beat hs-glass">
    <p className="hs-when">{t("When you say yes")}</p>
    <h3 className="hs-h3">{t("Signs them up with your ok")}</h3>
    <p className="hs-p">{t("Hale signs them up when you say yes. Paying is a parent’s tap.")}</p>
    <div className="hs-art"><div className="im-screen" data-motion-scene="chat">
     <HaleHead />
     <div className="im-thread">
      <OneStamp today={t("Today")} time={t("9:41 AM")} />
      <div className="im-run" data-motion-step="0.6"><TypingBubble /><div className="im-b in tail">{t("I can sign them up")} {t("for Swimmer 3, Saturdays 9:30,")} <span className="im-link">{t("with your ok")}</span>.</div></div>
     </div>
    </div></div>
   </div>
   <div className="hs-beat hs-glass">
    <p className="hs-when">{t("From your email")}</p>
    <h3 className="hs-h3">{t("Reads your Gmail and calendar")}</h3>
    <p className="hs-p">{t("It reads school and rec mail and keeps dates that moved.")}</p>
    <div className="hs-art"><div data-motion-scene="chat">
     <div className="im-screen">
      <HaleHead />
      <div className="im-thread">
       <OneStamp today={t("Today")} time={t("9:41 AM")} />
       <div className="im-run" data-motion-step="0.6"><TypingBubble /><div className="im-b in tail">{t("From Maya's school email: the winter concert moved to Thursday at 6. I’ll remind you that day.")}</div></div>
      </div>
     </div>
     <div className="im-event" data-motion-step="1.4"><div className="hs-rem-date"><span className="hs-rem-cal"><i>{t("Thu")}</i><b>6</b></span><div><div className="hs-rem-t">{t("The winter concert")}</div><div className="hs-wm">{t("Thursday · 6:00 p.m.")}</div></div></div></div>
    </div></div>
   </div>
   <div className="hs-beat hs-glass">
    <p className="hs-when">{t("For every one of them")}</p>
    <h3 className="hs-h3">{t("Knows the whole family")}</h3>
    <p className="hs-p">{t("Each kid’s age, what they like, and what’s already planned. One text can fix any of it.")}</p>
    <div className="hs-art"><div data-motion-scene="chat">
     <div className="im-screen">
      <HaleHead />
      <div className="im-thread">
       <OneStamp today={t("Today")} time={t("9:41 AM")} />
       <div className="im-run" data-motion-step="0.4"><TypingBubble /><div className="im-b in tail">{t("Here’s what I know so far about them.")}</div></div>
       <div className="im-run out" data-motion-step="1.4"><div className="im-b out tail">{t("Mia loves swimming. Theo is 3.")}</div></div>
       <div className="im-run" data-motion-step="2.4"><TypingBubble /><div className="im-b in tail">{t("Got it. I’ll use that when I find what fits, and when I sort the week.")}</div></div>
      </div>
     </div>
     <div className="im-chips"><span className="hs-did" data-motion-step="3.2"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>{t("Knows the family so far")}</span></div>
    </div></div>
   </div>
  </div>
 </div>
</section>
<section className="hs hs-wash-b" id="logistics">
 <div className="hs-wrap hs-grid hs-logi">
  <div className="hs-logi-l">
   <p className="hs-eyebrow">{t("The logistics")}</p>
   <h2 className="hs-h2">{t("Who, when and where, kept straight.")}</h2>
   <ul className="hs-list">
    <li><span className="hs-ic"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="14" height="12.5" rx="2.5" /><path d="M3 8.5h14M7 2.8v3.4M13 2.8v3.4" /></svg></span><div><h3 className="hs-h3">{t("One plan, everyone on it")}</h3><p className="hs-p">{t("Hale keeps the plan in the group chat, so every family sees the same who, when and where.")}</p></div></li>
    <li><span className="hs-ic"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="7.5" cy="7" r="2.8" /><path d="M2.5 16.2c.6-2.6 2.6-4.2 5-4.2s4.4 1.6 5 4.2" /><circle cx="14" cy="7.6" r="2.2" /><path d="M13.6 12.1c2 .1 3.4 1.5 3.9 3.6" /></svg></span><div><h3 className="hs-h3">{t("Your co-parent sees the same plan")}</h3><p className="hs-p">{t("Add Hale to the group you already share. Same plan, same week, on their own phone.")}</p></div></li>
    <li><span className="hs-ic"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 13.5V10l1.7-4.1A2 2 0 0 1 7 4.7h6a2 2 0 0 1 1.8 1.2l1.7 4.1v3.5" /><path d="M2.8 10h14.4v3.5H2.8z" /><circle cx="6.3" cy="15.3" r="1.3" /><circle cx="13.7" cy="15.3" r="1.3" /></svg></span><div><h3 className="hs-h3">{t("Who’s driving, sorted")}</h3><p className="hs-p">{t("Say who’s taking them. Hale keeps the driver straight, and the week stays in one place.")}</p></div></li>
    <li><span className="hs-ic"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 16.5s-6-3.6-6-8.1A3.4 3.4 0 0 1 10 6.3a3.4 3.4 0 0 1 6 2.1c0 4.5-6 8.1-6 8.1z" /></svg></span><div><h3 className="hs-h3">{t("Knows each kid's week")}</h3><p className="hs-p">{t("Ages, what they love, what’s already on their week. Ask “what do you know” to see it all, or fix it in one text.")}</p></div></li>
   </ul>
  </div>
  <div className="hs-logi-r">
   <div className="hs-card hs-week">
    <div className="hs-week-head"><span className="t">{t("This week")}</span><span className="hs-wm">{t("Shared with Alex")}</span></div>
    <div className="hs-wrow"><div className="hs-wday">{t("Mon")}<b>9</b></div><div><div className="hs-wt">{t("Swim, Swimmer 3")}</div><div className="hs-wm">{t("Mia · 4:30 PM")}</div></div><span className="hs-driver"><i>A</i>{t("Alex driving")}</span></div><div className="hs-wrow"><div className="hs-wday">{t("Tue")}<b>10</b></div><div><div className="hs-wt">{t("Soccer")}</div><div className="hs-wm">{t("Noah, Lily · 5:30 PM")}</div></div><span className="hs-driver"><i>T</i>{t("Tom driving")}</span></div><div className="hs-wrow"><div className="hs-wday">{t("Thu")}<b>12</b></div><div><div className="hs-wt">{t("Soccer")}</div><div className="hs-wm">{t("Noah, Lily · 5:30 PM")}</div></div><span className="hs-driver"><i>M</i>{t("Mei driving")}</span></div><div className="hs-wrow"><div className="hs-wday">{t("Sat")}<b>14</b></div><div><div className="hs-wt">{t("Leo & Aria’s party")}</div><div className="hs-wm">{t("Climbing gym · 2:00 PM")}</div></div><span className="hs-driver open">{t("Who’s driving?")}</span></div>
   </div>
   <div className="hs-card hs-memory">
    <div className="im-screen" data-motion-scene="chat">
     <HaleHead />
     <div className="im-thread">
      <OneStamp today={t("Today")} time={t("9:41 AM")} />
      <div className="im-run out" data-motion-step="0.4"><div className="im-b out tail">{t("What do you know about us?")}</div></div>
      <div className="im-run" data-motion-step="1.4"><TypingBubble /><div className="im-b in tail">{t("Mia is 6 and loves swimming and drawing. Theo is 3. Thursdays I think are soccer, tell me if that changed.")}</div></div>
     </div>
    </div>
   </div>
  </div>
 </div>
</section>
{promo ? null : (
<section className="hs hs-wash-c" id="pricing">
 <div className="hs-wrap">
  <div className="hs-head">
   <p className="hs-eyebrow">{t("Pricing")}</p>
   <h2 className="hs-h2">{blackFriday?.max ? blackFridayMaxHeadline(locale, blackFriday.max.saleLabel) : family ? t("Family, by the year.") : list || yearlyOnly ? t("Plus, by the year.") : t("What you pay.")}</h2>
   <p className="hs-lede">{blackFriday ? renewal : family ? t(yearlyOnly ? familyYearlyAnswer(currency) : familyPriceSentence(currency)) : yearlyOnly ? t(paidPlansYearlyAnswer(currency)) : list ? t(plusPriceSentence(currency)) : t(paidPlansLine)}</p>
  </div>
  <ol className="hs-tiers">
   <li className="hs-tier t-free">
    <div className="hs-tier-head"><span className="hs-tier-name">{t("Text")}</span><span className="hs-tier-num">01</span></div>
    <h3>{yearlyOnly ? "$0" : t("$0/mo")}</h3>
    <p className="hs-tier-meta">{t("In the thread you already have")}</p>
    <p className="hs-tier-body">{t("Chat on your own or in a group, with a fair-use hourly limit. Hale finds what's on near you.")}</p>
    <ul className="hs-checks"><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Chat anytime")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Live find")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Finds what fits")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Group chats and your co-parent")}</span></li></ul>
    <div className="hs-tier-cta"><TextDoor className="hs-btn-primary" placement="home_pricing" locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source}>{t("Text Hale")}</TextDoor></div>
   </li>
   {family ? (
   <li className="hs-tier t-plus">
    <div className="hs-tier-head"><span className="hs-tier-name">Family</span><span className="hs-tier-num">02</span></div>
    {yearlyOnly ? (
    <h3>{t(familyAnnualLabel(currency))}</h3>
    ) : (<>
    <h3>{t(familyMonthlyLabel(currency))}</h3>
    <p className="hs-tier-meta">{t(`or ${familyAnnualLabel(currency)}`)}</p>
    </>)}
    <p className="hs-tier-body">{t("Hale gets to know your family and keeps track, season to season.")}</p>
    <ul className="hs-checks"><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Knows your family")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Keeps them, season to season")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Signs them up.")}</span></li></ul>
    <div className="hs-tier-cta">
      <FoundingCheckoutLink className="hs-btn-primary" placement="home_pricing" phase="holiday" currency={currency} plan="plus" family interval="annual">{t(`Get Family, ${FAMILY_PRICE_DISPLAY[currency].annualLabel}`)}</FoundingCheckoutLink>
    </div>
   </li>
   ) : (<>
   <li className="hs-tier t-plus">
    <div className="hs-tier-head"><span className="hs-tier-name">Plus</span><span className="hs-tier-num">02</span></div>
    {blackFriday?.plus ? (
    <TierSalePrice price={blackFriday.plus} locale={locale} />
    ) : yearlyOnly ? (
    <h3>{t(plusAnnualLabel(currency))}</h3>
    ) : (<>
    <h3>{t(plusMonthlyLabel(currency))}</h3>
    <p className="hs-tier-meta">{t(orAnnualLabel(currency))}</p>
    </>)}
    <p className="hs-tier-body">{t("Hale gets to know your family and keeps track, season to season.")}</p>
    <ul className="hs-checks"><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Knows your family")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Keeps them, season to season")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Signs them up.")}</span></li></ul>
    <div className="hs-tier-cta">{blackFriday?.plus ? <FoundingCheckoutLink className="hs-btn-primary" placement="home_pricing" phase="black_friday" currency={blackFriday.currency} plan="plus" query={blackFriday.checkoutQuery}>{blackFridayPlanButton(locale, 'plus', blackFriday.plus.saleLabel)}</FoundingCheckoutLink> : list || yearlyOnly ? <TextDoor className="hs-btn-primary" placement="home_pricing" locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source}>{t("Text Hale")}</TextDoor> : <button type="button" className="hs-btn-soon" disabled>{t("Coming soon")}</button>}</div>
   </li>
   <li className="hs-tier t-max">
    <div className="hs-tier-head"><span className="hs-tier-name">Max</span><span className="hs-tier-num">03</span></div>
    {blackFriday?.max ? <TierSalePrice price={blackFriday.max} locale={locale} /> : <h3>{t(maxAnnualLabel(currency))}</h3>}
    <p className="hs-tier-body">{t("It watches more at once.")}</p>
    <ul className="hs-checks"><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Everything in Plus")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Searches deeper and watches more spots and signups at once.")}</span></li><li><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg><span>{t("Help with sign-ups")}</span></li></ul>
    <div className="hs-tier-cta">{blackFriday?.max ? <FoundingCheckoutLink className="hs-btn-primary" placement="home_pricing" phase="black_friday" currency={blackFriday.currency} plan="max" query={blackFriday.checkoutQuery}>{blackFridayPlanButton(locale, 'max', blackFriday.max.saleLabel)}</FoundingCheckoutLink> : yearlyOnly ? <TextDoor className="hs-btn-primary" placement="home_pricing" locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source}>{t("Text Hale")}</TextDoor> : <button type="button" className="hs-btn-soon" disabled>{t("Coming soon")}</button>}</div>
   </li>
   </>)}
  </ol>
  <p className="hs-meta hs-foot-note">{blackFriday ? blackFridayYearlyNote(locale) : family ? t("Family is available today.") : list || yearlyOnly ? t("Plus is available today.") : t("Paid plans are Plus and Max.")}</p>
 </div>
</section>
)}
<section className="hs hs-wash-d" id="faq">
 <div className="hs-wrap hs-grid">
  <div className="hs-faq-l">
   <p className="hs-eyebrow">{t("Questions")}</p>
   <h2 className="hs-h2">{t("What parents ask first.")}</h2>
   <a className="hs-more hs-desktop-only" href={localeHref(locale, "/faq")}><span>{t("All questions")}</span><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" /></svg></a>
  </div>
  <div className="hs-faq-r">
   {promo ? <PromoFaqItems promo={promo} oneDay={blackFriday != null} locale={locale} /> : (<>
   <FaqItem id="does-hale-book-or-register-for-me" question={t("Does Hale book or register for me?")}>{t(SIGNUP_ANSWER)}</FaqItem>
   <FaqItem id="is-it-free" question={family ? t("What does Family cost?") : list || yearlyOnly ? t("What does Plus cost?") : t("What's the cost?")}>{blackFriday ? renewal : family ? t(yearlyOnly ? familyYearlyAnswer(currency) : familyPriceStartSentence(currency)) : yearlyOnly ? t(paidPlansYearlyAnswer(currency)) : list ? t(plusPriceStartSentence(currency)) : t(paidPlansLine)}</FaqItem>
   </>)}
   <FaqItem id="do-i-need-an-app" question={t("Do I need an app?")}>{t("No. Hale works in iMessage and regular texts. Add it to a group chat, or text it on its own.")}</FaqItem>
   <FaqItem id="what-about-our-privacy" question={t("What about our privacy?")}><Phrase locale={locale} sentence="We don’t sell your family’s data. When you buy a plan, Meta gets a hashed email and phone, your IP, browser type and its click cookies, only to measure our ads. Nothing from your inbox or personal calendar shows up in a group chat. Tell Hale to stop texting, in any words, and it stops right away. Our privacy policy has the details." phrase="privacy policy" href={localeHref(locale, "/privacy")} /></FaqItem>
   <a className="hs-more hs-mobile-only" href={localeHref(locale, "/faq")}><span>{t("All questions")}</span><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" /></svg></a>
  </div>
 </div>
</section>
<section className="hs hs-close-sec" id="start">
 <div className="hs-wrap">
  <div className="hs-close-card">
   <img className="hs-close-art" src={shoreSrc} alt="" aria-hidden="true" />
   <span className="hs-close-scrim" aria-hidden="true" />
   <div className="hs-close-body">
    <span className="hs-close-brand"><img src={logoSrc} alt="" /><svg className="wordmark" viewBox="0 0 905.840370 590.701960" fill="currentColor" aria-hidden="true"><g transform="translate(-13.212024,604.064051) scale(0.100000,-0.100000)"><path d="M2672 5952 c-69 -25 -121 -68 -151 -125 -26 -52 -40 -165 -86 -722 -44 -533 -105 -1601 -105 -1847 0 -53 -4 -99 -9 -102 -5 -3 -143 -31 -307 -61 -165 -31 -414 -78 -555 -105 -141 -28 -264 -50 -274 -50 -15 0 -16 13 -11 158 4 86 11 290 16 452 24 677 99 1773 136 1985 19 104 12 142 -35 217 -42 67 -104 100 -196 106 -132 8 -228 -45 -285 -158 -37 -73 -43 -101 -74 -335 -69 -519 -118 -1161 -146 -1920 -7 -165 -15 -376 -18 -470 l-7 -170 -85 -16 c-142 -27 -207 -66 -253 -154 -51 -99 -13 -253 79 -314 65 -43 126 -49 229 -25 20 5 20 0 22 -623 2 -622 14 -1033 35 -1168 31 -205 122 -298 293 -299 101 -1 160 20 210 76 89 98 103 181 86 524 -7 142 -16 563 -18 935 -5 655 -5 677 13 683 56 17 989 200 1082 212 l52 7 0 -544 c0 -797 25 -1307 72 -1458 16 -51 31 -75 72 -116 67 -67 129 -89 230 -83 120 8 248 86 281 172 18 48 18 80 -8 301 -30 251 -39 486 -44 1156 l-6 677 29 6 c16 3 58 10 93 15 158 25 240 120 229 265 -13 152 -127 249 -273 231 l-55 -7 0 74 c0 111 28 699 45 963 18 267 31 440 76 1026 32 415 33 428 16 482 -23 73 -47 101 -115 133 -77 36 -202 43 -280 16z M6328 5839 c-47 -14 -113 -71 -139 -120 -19 -39 -39 -125 -78 -349 -204 -1162 -289 -2937 -185 -3875 70 -640 252 -925 589 -925 284 0 540 290 438 495 -38 75 -92 108 -178 109 -49 1 -69 -4 -108 -27 -27 -16 -50 -27 -52 -25 -31 36 -67 176 -94 373 -36 254 -45 451 -44 925 1 833 37 1267 203 2410 36 251 90 700 90 753 0 126 -56 209 -162 242 -64 20 -229 28 -280 14z M4447 3885 c-145 -55 -294 -167 -430 -322 -413 -469 -744 -1199 -807 -1778 -21 -197 -4 -444 41 -593 56 -181 168 -325 300 -386 91 -42 157 -56 258 -56 145 0 311 59 441 158 158 119 327 336 454 582 l63 122 7 -78 c31 -340 118 -571 257 -678 95 -74 250 -97 381 -56 68 21 214 104 261 148 162 151 33 448 -181 418 -23 -3 -57 -13 -74 -22 -30 -15 -32 -15 -45 2 -25 34 -53 171 -73 359 -18 167 -23 659 -10 875 20 301 16 328 -50 403 -92 105 -308 109 -413 9 -45 -42 -69 -100 -79 -186 -8 -76 -10 -80 -53 -120 -46 -43 -95 -133 -95 -177 0 -34 -75 -236 -163 -439 -200 -463 -387 -729 -527 -747 -36 -5 -43 -2 -74 31 -119 126 -62 599 129 1066 168 411 423 825 594 964 34 27 120 72 125 64 1 -1 11 -25 21 -53 47 -131 206 -196 362 -150 59 18 135 81 164 136 45 90 31 226 -31 302 -68 81 -166 113 -296 94 l-72 -10 -44 36 c-76 62 -144 90 -228 94 -48 2 -88 -2 -113 -12z M8179 3729 c-392 -58 -837 -524 -1049 -1099 -43 -116 -97 -325 -115 -444 -8 -54 -22 -119 -31 -143 -16 -40 -16 -59 -5 -201 37 -445 135 -724 329 -932 149 -161 337 -240 571 -240 372 0 785 232 1056 593 94 125 175 280 182 350 15 143 -71 246 -203 247 -91 0 -133 -26 -229 -146 -258 -320 -544 -506 -758 -492 -89 6 -137 29 -200 97 -82 88 -142 249 -154 416 l-5 80 63 24 c109 41 299 136 416 209 160 100 253 173 369 287 161 159 258 302 323 476 117 310 87 584 -83 753 -124 124 -314 190 -477 165z m89 -522 c31 -25 46 -73 46 -148 -1 -248 -189 -472 -557 -664 -68 -36 -129 -65 -136 -65 -15 0 -9 24 39 171 94 286 261 547 423 663 87 62 145 75 185 43z" /></g></svg></span>
    {promo && !blackFriday ? (<>
    <h2>{holidayMaxFor(locale, promo.max.saleLabel)}</h2>
    <p className="hs-close-sub">{holidayCloseSub(locale, promo.plus.saleLabel)}</p>
    </>) : (<>
    <h2>{blackFriday?.max ? blackFridayCloseHeadline(locale, blackFriday.max.saleLabel) : t("Start with a text.")}</h2>
    <p className="hs-close-sub">{blackFriday ? renewal : family ? t(yearlyOnly ? familyYearlyAnswer(currency) : familyCloseSentence(currency)) : yearlyOnly ? t(paidPlansYearlyAnswer(currency)) : list ? t(plusCloseSentence(currency)) : t(paidPlansLine)}</p>
    </>)}
    <div className="hs-close-cta"><TextDoor className="btn btn-hero" placement="closing" locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source}><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M8 2.5c3.3 0 6 2.2 6 4.9s-2.7 4.9-6 4.9c-.7 0-1.3-.1-1.9-.2L3 13.5l.9-2.5C2.7 10.1 2 8.8 2 7.4 2 4.7 4.7 2.5 8 2.5z" /></svg>{t("Text Hale")}</TextDoor></div>
    <p className="hs-close-terms">{t("Text Hale to start.")}</p>
   </div>
  </div>
 </div>
</section>

</div>



      </div>
      {blackFriday ? <BlackFridaySticky offer={blackFriday} locale={locale} /> : promo ? <PromoStickyCta promo={promo} locale={locale} smsNumber={smsNumber} prefill={prefill} mode={mode} source={source} /> : null}
      <SiteFooter locale={locale} />
    </>
  );
}
