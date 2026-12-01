import logo from '~/assets/hale-logo.jpeg';
import { FaqItem } from '~/components/redesign/faq-item';
import { TextDoor } from '~/components/redesign/text-door';
import { tx } from '~/components/redesign/tx';
import type { Locale } from '~/i18n/routing';
import {
  type BlackFridayOffer,
  blackFridayHeardPrice,
  blackFridayPlanButton,
  blackFridayRefundLine,
} from '~/lib/promo/black-friday';
import { type HolidayPromo, PROMO_OFFER_ID, type PromoTierPrice } from '~/lib/promo/holiday';
import {
  heroCompactButton,
  holidayCardLede,
  holidayMaxCta,
  promoAfterDec31,
  promoChips,
  promoFinePrint,
  promoJoinBy,
  promoKicker,
  promoPriceLabel,
  promoRefundAnswer,
  promoSaleLabel,
  promoSaleLines,
  promoSeeOffer,
  promoTextHale,
  promoTextStart,
  promoYearUnit,
  whatHaleDoesBody,
  whatHaleDoesHeading,
} from '~/lib/promo/promo-copy';
import { ONE_LINER, REFUND_EMAIL } from '~/lib/site/narrative';
import { BlackFridaySticky } from './black-friday-sticky';
import { FoundingCheckoutLink } from './founding-checkout-link';
import { PromoStickyReveal } from './promo-sticky';

/**
 * Holiday promo surfaces (Design, Nov 2026), copy aligned to the 11-23 narrative.
 *
 * Copy rules this file is held to (holiday-promo.test.ts):
 *  - the sale name leads, with the Max sale price as the big numeral under it
 *    and the regular Max price struck beside it (Barton, Nov 16 1:07 PM ET);
 *    Plus sits on the line below, also struck regular → sale;
 *  - never was / save / % off wording; the struck price says it;
 *  - plain "$" in both countries and no CAD / USD beside any price: the
 *    numbers themselves change with the visitor's country;
 *  - yearly only, no monthly option and no trial wording;
 *  - signup on pricing is "Signs them up with your ok"; no camp-finding,
 *    no child names, no referral or gift offer.
 *
 * Look: both phases share one treatment, the Notes-app page (IG style D).
 * Ruled cream paper, brush headline, marker highlight on "Sale", and the flat
 * navy turtle. On desktop the turtle sits in the corner and a Messages phone
 * fills the right column. Phase still switches the sale name. The rules live
 * in promo.css on .promo-sec.promo-notes, so the banner, sticky bar, and price
 * cards stay as they are.
 */

interface DoorProps {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
  mode: 'chooser' | 'sms';
}

function Bubble() {
  return (
    <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M10 2.75c4.28 0 7.75 2.86 7.75 6.38 0 3.53-3.47 6.38-7.75 6.38-.86 0-1.69-.11-2.46-.33L3.6 16.9a.4.4 0 0 1-.56-.46l.83-2.97C2.88 12.36 2.25 10.8 2.25 9.13c0-3.52 3.47-6.38 7.75-6.38Z" />
    </svg>
  );
}

function Arrow() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 8h10M9 4l4 4-4 4" />
    </svg>
  );
}

function Check() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}

/** Thin strip above the header: sale name, the Max and Plus prices, a jump to the offer. */
export function PromoBanner({
  promo,
  locale = 'en',
  cyberMonday = false,
  jump = true,
}: {
  promo: HolidayPromo;
  locale?: Locale;
  cyberMonday?: boolean;
  /** False on /pricing. The jump lands on this page. */
  jump?: boolean;
}) {
  const max = promoPriceLabel(locale, promo.max.saleLabel);
  const plus = promoPriceLabel(locale, promo.plus.saleLabel);
  return (
    <div
      className="rd promo-bar"
      data-promo-phase={cyberMonday ? 'black_friday' : promo.phase}
      data-promo-currency={promo.currency}
    >
      <p className="promo-bar-in">
        <strong className="promo-bar-sale">{promoSaleLabel(locale, cyberMonday)}</strong>
        <span className="promo-bar-offer">
          Max <b>{max}</b>
          <span className="promo-bar-long">, Plus {plus}</span>
          <span className="promo-bar-long">. {promoJoinBy(locale)}</span>.
        </span>
        {jump ? (
          <a className="promo-bar-link" href={`#${PROMO_OFFER_ID}`}>
            {locale === 'en' ? (
              <>
                See<span className="promo-bar-long"> the</span> offer
              </>
            ) : (
              promoSeeOffer(locale)
            )}
            <Arrow />
          </a>
        ) : null}
      </p>
    </div>
  );
}

/** The big Max sale price, with the regular Max price struck beside it. */
function PriceLockup({
  promo,
  plus,
  max,
  locale,
}: {
  promo: HolidayPromo;
  plus?: PromoTierPrice | null;
  max?: PromoTierPrice | null;
  locale: Locale;
}) {
  const shownPlus = plus ?? promo.plus;
  const shownMax = max ?? promo.max;
  const maxPrice = shownMax;
  // French writes the dollar sign after the number: "99 $/an", like every
  // other French price on the site.
  const symbolAfter = locale === 'fr';
  return (
    <div className="promo-offer">
      <p className="promo-offer-tier">Max</p>
      <p className="promo-price">
        <span className="promo-sr">
          Max: {blackFridayHeardPrice(locale, maxPrice.saleLabel, maxPrice.regularLabel)}
        </span>
        {symbolAfter ? null : (
          <span className="promo-price-sym" aria-hidden="true">
            {promo.symbol}
          </span>
        )}
        <span className="promo-price-num" aria-hidden="true">
          {maxPrice.sale}
        </span>
        <span className="promo-price-side" aria-hidden="true">
          <s className="promo-price-regular">{promoPriceLabel(locale, maxPrice.regularLabel)}</s>
          <span className="promo-price-per">
            {symbolAfter ? `${promo.symbol}${promoYearUnit(locale)}` : promoYearUnit(locale)}
          </span>
        </span>
      </p>
      <p className="promo-offer-plus">
        <span className="promo-sr">
          Plus: {blackFridayHeardPrice(locale, shownPlus.saleLabel, shownPlus.regularLabel)}
        </span>
        <span aria-hidden="true">
          <span className="promo-offer-plus-name">Plus</span>{' '}
          <s className="promo-price-regular">{promoPriceLabel(locale, shownPlus.regularLabel)}</s>{' '}
          <b>{promoPriceLabel(locale, shownPlus.saleLabel)}</b>
        </span>
      </p>
    </div>
  );
}

/**
 * The style-D group chat, same order as the share card: Priya, then Hale's
 * three lines, then the outgoing yes. French and Chinese are that card's lines.
 */
const PHONE_THREAD: Record<
  Locale,
  {
    label: string;
    group: string;
    delivered: string;
    priya: string;
    hale: readonly [string, string, string];
    mine: string;
  }
> = {
  en: {
    group: 'Saturday crew',
    delivered: 'Delivered',
    priya: 'we should do something saturday',
    hale: ['toddler swim', 'saturday, 10am', 'at the community centre'],
    mine: 'we’re in 🙌',
    label:
      'Saturday crew group chat. Priya: we should do something saturday. Hale: toddler swim. saturday, 10am. at the community centre. You: we’re in. Delivered.',
  },
  fr: {
    group: 'La gang du samedi',
    delivered: 'Distribué',
    priya: 'on devrait faire quelque chose samedi',
    hale: ['natation pour les tout-petits', 'samedi à 10 h', 'au centre communautaire'],
    mine: 'on est partants 🙌',
    label:
      'Conversation, La gang du samedi. Priya : on devrait faire quelque chose samedi. Hale : natation pour les tout-petits. samedi à 10 h. au centre communautaire. Vous : on est partants. Distribué.',
  },
  zh: {
    group: '周六小队',
    delivered: '已送达',
    priya: '我们周六应该做点什么',
    hale: ['幼儿游泳', '周六上午 10 点', '在社区中心'],
    mine: '我们去 🙌',
    label:
      '周六小队群聊。Priya：我们周六应该做点什么。Hale：幼儿游泳。周六上午 10 点。在社区中心。你：我们去。已送达。',
  },
};

/** iPhone-proportion Messages screen. Hidden below the desktop breakpoint. */
function PromoPhone({ locale }: { locale: Locale }) {
  const chat = PHONE_THREAD[locale];
  return (
    <div className="promo-phone" role="img" aria-label={chat.label}>
      <div className="promo-phone-bezel" aria-hidden="true">
        <div className="promo-phone-screen">
          <div className="promo-phone-status">
            <span>9:41</span>
            <span className="promo-phone-sig" />
          </div>
          <span className="promo-phone-island" />
          <div className="promo-phone-head">
            <span className="promo-phone-back">‹</span>
            <span className="promo-phone-stack">
              <span className="promo-phone-av promo-phone-av-j">J</span>
              <span className="promo-phone-av promo-phone-av-p">P</span>
              <img className="promo-phone-av" src={logo.src} alt="" />
            </span>
            <span className="promo-phone-group">{chat.group} ›</span>
          </div>
          <div className="promo-phone-thread">
            <div className="promo-phone-run">
              <span className="promo-phone-who">Priya</span>
              <div className="promo-phone-line">
                <span className="promo-phone-av promo-phone-av-p">P</span>
                <span className="promo-phone-bubble">{chat.priya}</span>
              </div>
            </div>
            <div className="promo-phone-run">
              <span className="promo-phone-who">Hale</span>
              {chat.hale.map((text, index) => (
                <div className="promo-phone-line" key={text}>
                  {index === chat.hale.length - 1 ? (
                    <img className="promo-phone-av" src={logo.src} alt="" />
                  ) : (
                    <span className="promo-phone-av promo-phone-av-gap" />
                  )}
                  <span className="promo-phone-bubble">{text}</span>
                </div>
              ))}
            </div>
            <div className="promo-phone-out">
              <span className="promo-phone-bubble promo-phone-bubble-out">{chat.mine}</span>
              <span className="promo-phone-delivered">{chat.delivered}</span>
            </div>
          </div>
          <div className="promo-phone-compose">
            <span className="promo-phone-plus">+</span>
            <span className="promo-phone-field">iMessage</span>
          </div>
          <span className="promo-phone-home" />
        </div>
      </div>
    </div>
  );
}

/** Max checkout and the text door. On /pricing, Max is the dark primary, Plus sits beside it, and the text door stays under them. */
function PlanLabel({ full, compact }: { full: string; compact: string | null }) {
  if (!compact) return full;
  return (
    <>
      <b className="promo-label-full">{full}</b>
      <b className="promo-label-short">{compact}</b>
    </>
  );
}

function SaleCtas({
  buyFirst,
  maxLabel,
  plusLabel,
  maxCompact,
  plusCompact,
  phase,
  currency,
  checkoutQuery,
  door,
}: {
  buyFirst: boolean;
  maxLabel: string;
  plusLabel: string;
  maxCompact: string | null;
  plusCompact: string | null;
  phase: HolidayPromo['phase'];
  currency: HolidayPromo['currency'];
  checkoutQuery: string;
  door: DoorProps;
}) {
  const text = (
    <span className="promo-cta" data-promo-weight={buyFirst ? 'text' : 'primary'}>
      <TextDoor
        className={buyFirst ? 'promo-lockin' : 'btn btn-hero promo-btn'}
        placement="promo_section"
        {...door}
      >
        {buyFirst ? null : <Bubble />}
        {promoTextStart(door.locale)}
      </TextDoor>
    </span>
  );
  const buy = (
    <span className="promo-cta" data-promo-weight={buyFirst ? 'primary' : 'secondary'}>
      <FoundingCheckoutLink
        className={buyFirst ? 'btn btn-hero promo-btn' : 'promo-lockin'}
        placement="promo_section"
        phase={phase}
        currency={currency}
        plan="max"
        query={checkoutQuery}
      >
        <PlanLabel full={maxLabel} compact={maxCompact} />
        <Arrow />
      </FoundingCheckoutLink>
    </span>
  );
  const plus = (
    <span className="promo-cta" data-promo-weight="secondary">
      <FoundingCheckoutLink
        className="promo-btn-plus"
        placement="promo_section"
        phase={phase}
        currency={currency}
        plan="plus"
        query={checkoutQuery}
      >
        <PlanLabel full={plusLabel} compact={plusCompact} />
      </FoundingCheckoutLink>
    </span>
  );
  return (
    <div className="promo-ctas" data-promo-cta-order={buyFirst ? 'buy-first' : 'text-first'}>
      {buyFirst ? buy : text}
      {buyFirst ? plus : null}
      {buyFirst ? text : buy}
    </div>
  );
}

/** The sale offer. The id is what the banner and sticky bar jump to. */
export function PromoSection({
  promo,
  todayPlus = null,
  todayMax = null,
  checkoutQuery = '',
  cyberMonday = false,
  buyFirst = false,
  ...door
}: {
  promo: HolidayPromo;
  todayPlus?: PromoTierPrice | null;
  todayMax?: PromoTierPrice | null;
  checkoutQuery?: string;
  /** Cyber Monday gate is open (through 2026-12-01T08:00:00Z). */
  cyberMonday?: boolean;
  /** /pricing: Max buy is the dark primary and sits above the text door. */
  buyFirst?: boolean;
} & DoorProps) {
  const plusPrice = todayPlus ?? promo.plus;
  const maxPrice = todayMax ?? promo.max;
  const oneDay =
    cyberMonday || plusPrice.sale !== promo.plus.sale || maxPrice.sale !== promo.max.sale;
  const { locale } = door;
  const saleLines = promoSaleLines(locale, oneDay);
  const ctas = (
    <SaleCtas
      buyFirst={buyFirst}
      maxLabel={
        oneDay
          ? blackFridayPlanButton(locale, 'max', maxPrice.saleLabel)
          : holidayMaxCta(locale, maxPrice.saleLabel)
      }
      plusLabel={blackFridayPlanButton(locale, 'plus', plusPrice.saleLabel)}
      maxCompact={buyFirst ? heroCompactButton(locale, 'max', maxPrice.saleLabel) : null}
      plusCompact={buyFirst ? heroCompactButton(locale, 'plus', plusPrice.saleLabel) : null}
      phase={promo.phase}
      currency={promo.currency}
      checkoutQuery={checkoutQuery}
      door={door}
    />
  );
  return (
    <section
      className={buyFirst ? 'hs promo-sec promo-notes promo-buy-first' : 'hs promo-sec promo-notes'}
      id={PROMO_OFFER_ID}
      aria-labelledby={`${PROMO_OFFER_ID}-h`}
      data-promo-phase={oneDay ? 'black_friday' : promo.phase}
      data-promo-currency={promo.currency}
    >
      <div className="hs-wrap">
        <div className="promo-card">
          <div className="promo-notes-bar" aria-hidden="true">
            <span className="promo-notes-back" />
            <span className="promo-notes-done" />
          </div>
          <div className="promo-sheet">
            <div className="promo-main">
              <p className="promo-kicker">{promoKicker(locale, oneDay)}</p>
              <h2 className="promo-sale" id={`${PROMO_OFFER_ID}-h`}>
                <span>{saleLines.lead}</span>
                {saleLines.accent ? (
                  <>
                    {locale === 'zh' ? null : ' '}
                    <span className="promo-sale-word">{saleLines.accent}</span>
                  </>
                ) : null}
              </h2>
              <PriceLockup promo={promo} plus={plusPrice} max={maxPrice} locale={locale} />
              {buyFirst ? null : (
                <p className="promo-price-note">{blackFridayRefundLine(locale)}</p>
              )}
              {buyFirst ? ctas : null}
              {buyFirst ? (
                <p className="promo-price-note">{blackFridayRefundLine(locale)}</p>
              ) : null}
              {oneDay ? null : <p className="promo-lede">{holidayCardLede(locale)}</p>}
              <ul className="promo-chips">
                {promoChips(locale).map((chip) => (
                  <li key={chip}>{chip}</li>
                ))}
              </ul>
              {buyFirst ? null : ctas}
              <p className="promo-fine">{promoFinePrint(locale, oneDay)}</p>
            </div>
            <div className="promo-notes-aside" aria-hidden="true">
              <img
                className="promo-notes-mark"
                src={logo.src}
                width={logo.width}
                height={logo.height}
                alt=""
              />
            </div>
            <PromoPhone locale={door.locale} />
          </div>
          <ol className="promo-points">
            <li>
              <span className="promo-pt-ic" aria-hidden="true">
                <Check />
              </span>
              <div>
                <h3>{tx(locale, 'Refund anytime')}</h3>
                <p>
                  <RefundAnytimeBody locale={locale} />
                </p>
              </div>
            </li>
            <li>
              <span className="promo-pt-ic" aria-hidden="true">
                <Check />
              </span>
              <div>
                <h3>{whatHaleDoesHeading(locale)}</h3>
                <p>{whatHaleDoesBody(locale)}</p>
              </div>
            </li>
          </ol>
        </div>
      </div>
    </section>
  );
}

/** The FAQ's neutral "after Dec 31" fact. Exported for the tests. */
export function foundingAfterLine(promo: HolidayPromo, locale: Locale = 'en'): string {
  return promoAfterDec31(locale, promo.max.saleLabel, promo.plus.saleLabel);
}

/** Refund card body. The address stays a mailto link in every language. */
function RefundAnytimeBody({ locale }: { locale: Locale }) {
  const sentence = tx(
    locale,
    `Changed your mind? Email ${REFUND_EMAIL} and we’ll refund you, any time.`,
  );
  const at = sentence.indexOf(REFUND_EMAIL);
  if (at < 0) return sentence;
  return (
    <>
      {sentence.slice(0, at)}
      <a href={`mailto:${REFUND_EMAIL}`}>{REFUND_EMAIL}</a>
      {sentence.slice(at + REFUND_EMAIL.length)}
    </>
  );
}

/** The promo questions, in the site's FAQ rows. */
export function PromoFaqItems({
  promo,
  oneDay = false,
  locale = 'en',
}: {
  promo: HolidayPromo;
  oneDay?: boolean;
  locale?: Locale;
}) {
  const refund = promoRefundAnswer(locale);
  return (
    <>
      {oneDay ? null : (
        <FaqItem id="what-happens-after-dec-31" question={tx(locale, 'What happens after Dec 31?')}>
          {foundingAfterLine(promo, locale)}
        </FaqItem>
      )}
      <FaqItem id="can-i-get-a-refund" question={tx(locale, 'Can I get a refund?')}>
        {refund.before}
        {REFUND_EMAIL}
        {refund.after}
      </FaqItem>
      <FaqItem id="what-does-hale-do" question={tx(locale, 'What does Hale do?')}>
        {tx(locale, ONE_LINER)} {tx(locale, 'Signs them up with your ok.')}{' '}
        {tx(locale, 'No app to download.')}
      </FaqItem>
      <FaqItem id="why-this-currency" question={tx(locale, 'Why do I see this currency?')}>
        {tx(
          locale,
          'Prices follow where you are: Canadian dollars in Canada, US dollars in the US. Checkout charges the same currency.',
        )}
      </FaqItem>
    </>
  );
}

/** Card price for a paid tier on the pricing page: regular struck, sale beside it. */
export function TierSalePrice({
  price,
  locale = 'en',
}: {
  price: PromoTierPrice;
  locale?: 'en' | 'fr' | 'zh';
}) {
  return (
    <h3 className="promo-tier-price">
      <span className="promo-sr">
        {blackFridayHeardPrice(locale, price.saleLabel, price.regularLabel)}
      </span>
      <span className="promo-tier-pair" aria-hidden="true">
        <s className="promo-tier-regular">{promoPriceLabel(locale, price.regularLabel)}</s>
        <span className="promo-tier-sale">{promoPriceLabel(locale, price.saleLabel)}</span>
      </span>
    </h3>
  );
}

/** Mobile-only bar pinned to the bottom once the hero is gone, hidden over the offer itself. */
export function PromoStickyCta({
  promo,
  blackFriday = null,
  ...door
}: { promo: HolidayPromo; blackFriday?: BlackFridayOffer | null } & DoorProps) {
  if (blackFriday) {
    return <BlackFridaySticky offer={blackFriday} locale={door.locale} />;
  }
  return (
    <PromoStickyReveal phase={promo.phase}>
      <div className="promo-sticky-copy">
        <strong>{promoSaleLabel(door.locale, blackFriday != null)}</strong>
        <span>
          Max {promoPriceLabel(door.locale, promo.max.saleLabel)}, Plus{' '}
          {promoPriceLabel(door.locale, promo.plus.saleLabel)}. {promoJoinBy(door.locale)}
        </span>
      </div>
      <TextDoor className="promo-sticky-btn" placement="promo_sticky" {...door}>
        {promoTextHale(door.locale)}
      </TextDoor>
    </PromoStickyReveal>
  );
}
