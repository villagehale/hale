import { MONTHLY_PRICE_DISPLAY, type PricingHeadline } from '@hale/types';
import type { Locale } from '~/i18n/routing';
import { FOUNDING_REFUND_LINE } from './holiday';

/**
 * Parent-facing promo words. The data model keeps saleName "Holiday Sale".
 * While the Cyber Monday gate is open the visible label is the CM name.
 * From 2026-12-01T08:00:00Z the holiday name returns.
 * Plain "$" only. No was / save / % off, and no "today".
 */

/** Monthly amount, written the way this locale already writes a price. Does not force a year. */
export function monthlyPriceLabel(locale: Locale, perMonth: string): string {
  const amount = perMonth.match(/\$(\d+)/)?.[1];
  if (!amount) return perMonth;
  if (locale === 'fr') return `${amount} $/mois`;
  if (locale === 'zh') return `每月 $${amount}`;
  return perMonth;
}

export function monthlyPlanButton(
  locale: Locale,
  plan: 'plus' | 'max',
  currency: 'CAD' | 'USD',
): string {
  const price = monthlyPriceLabel(
    locale,
    MONTHLY_PRICE_DISPLAY[plan === 'max' ? 'family' : 'plus'][currency].perMonth,
  );
  if (plan === 'max') {
    if (locale === 'fr') return `Prends\u00A0Max,\u00A0${price.replaceAll(' ', '\u00A0')}`;
    if (locale === 'zh') return `开通 Max，${price}`;
    return `Get Max at ${price}`;
  }
  if (locale === 'fr') return `Prends\u00A0Plus,\u00A0${price.replaceAll(' ', '\u00A0')}`;
  if (locale === 'zh') return `开通 Plus，${price}`;
  return `Get Plus, ${price}`;
}

/** Annual stays the selected choice. The sale name rides on that choice. */
export function billingIntervalCopy(locale: Locale): {
  group: string;
  annual: string;
  monthly: string;
  billed: string;
} {
  if (locale === 'fr') {
    return {
      group: 'Période',
      annual: 'Annuel',
      monthly: 'Mensuel',
      billed: 'Facturé chaque mois.',
    };
  }
  if (locale === 'zh') {
    return { group: '怎么付', annual: '按年', monthly: '按月', billed: '按月计费。' };
  }
  return {
    group: 'Billing period',
    annual: 'Annual',
    monthly: 'Monthly',
    billed: 'Billed monthly.',
  };
}

export function promoPriceLabel(locale: Locale, saleLabel: string): string {
  const amount = saleLabel.match(/\$(\d+)/)?.[1];
  if (!amount) return saleLabel;
  if (locale === 'fr') return `${amount} $/an`;
  if (locale === 'zh') return `每年 $${amount}`;
  return saleLabel;
}

/**
 * The struck regular price beside the big numeral. The unit already sits under it
 * (promoYearUnit), so this is the amount alone: `$329`, `329 $`.
 */
export function promoStruckAmount(locale: Locale, regularLabel: string): string {
  const amount = regularLabel.match(/\$(\d+)/)?.[1];
  if (!amount) return regularLabel;
  return locale === 'fr' ? `${amount} $` : `$${amount}`;
}

/** The unit under the big sale numeral. Same yearly words as promoPriceLabel. */
export function promoYearUnit(locale: Locale): string {
  if (locale === 'fr') return '/an';
  if (locale === 'zh') return '每年';
  return '/yr';
}

/** Full sale name for the banner, sticky, tags, and close. */
export function promoSaleLabel(locale: Locale, cyberMonday: boolean): string {
  if (cyberMonday) {
    if (locale === 'zh') return '网络星期一';
    if (locale === 'fr') return 'Soldes Cyber Monday';
    return 'Cyber Monday sale';
  }
  if (locale === 'zh') return '节日特惠';
  if (locale === 'fr') return 'Soldes des Fêtes';
  return 'Holiday Sale';
}

/** Two lines of the notes headline. Accent is the highlighted word. */
export function promoSaleLines(
  locale: Locale,
  cyberMonday: boolean,
): { lead: string; accent: string | null } {
  if (cyberMonday) {
    if (locale === 'zh') return { lead: '网络星期一', accent: null };
    if (locale === 'fr') return { lead: 'Soldes', accent: 'Cyber Monday' };
    return { lead: 'Cyber Monday', accent: 'sale' };
  }
  if (locale === 'zh') return { lead: '节日', accent: '特惠' };
  if (locale === 'fr') return { lead: 'Soldes', accent: 'des Fêtes' };
  return { lead: 'Holiday', accent: 'Sale' };
}

export function promoKicker(locale: Locale, cyberMonday: boolean): string {
  if (cyberMonday) return promoSaleLabel(locale, true);
  if (locale === 'fr') return 'Nos soldes des Fêtes cette saison';
  if (locale === 'zh') return '这个季节的节日特惠';
  return 'Our holiday sale this season';
}

export function promoJoinBy(locale: Locale): string {
  if (locale === 'fr') return 'Inscris\u2011toi d\u2019ici le 31\u00A0décembre';
  if (locale === 'zh') return '12\u00A0月\u00A031\u00A0日前加入';
  return 'Join by Dec\u00A031';
}

export function promoSeeOffer(locale: Locale): string {
  if (locale === 'fr') return "Voir l'offre";
  if (locale === 'zh') return '查看优惠';
  return 'See the offer';
}

/**
 * FAQ line for families who join after Dec 31. The sale price is the first
 * year's price; the plan then renews at its regular price (Barton, 2026-12-01).
 * The amounts stay plain dollar labels.
 */
export function promoAfterDec31(
  locale: Locale,
  maxLabel: string,
  plusLabel: string,
  maxRegularLabel: string,
  plusRegularLabel: string,
): string {
  const max = promoPriceLabel(locale, maxLabel);
  const plus = promoPriceLabel(locale, plusLabel);
  const maxRegular = promoPriceLabel(locale, maxRegularLabel);
  const plusRegular = promoPriceLabel(locale, plusRegularLabel);
  if (locale === 'fr') {
    return `Les familles qui s'inscrivent d'ici le 31 décembre paient ${max} pour Max ou ${plus} pour Plus la première année. Ensuite, Max se renouvelle à ${maxRegular} et Plus à ${plusRegular}. Les familles qui s'inscrivent après paient le prix habituel.`;
  }
  if (locale === 'zh') {
    return `12 月 31 日前加入的家庭，首年 Max 付 ${max}，Plus 付 ${plus}。之后 Max 按${maxRegular} 续订，Plus 按${plusRegular} 续订。之后加入的家庭付常规价格。`;
  }
  return `Families who join by Dec 31 pay ${max} for Max or ${plus} for Plus for their first year. After that, Max renews at ${maxRegular} and Plus at ${plusRegular}. Families who join after Dec 31 pay the regular price.`;
}

/**
 * Under a sale price on a pricing tier card: it is a first-year price, and the
 * regular price it renews at. Then the refund line.
 */
export function firstYearTierLine(locale: Locale, regularLabel: string): string {
  const regular = promoPriceLabel(locale, regularLabel);
  if (locale === 'fr') {
    return `Prix de la première année. Se renouvelle à ${regular}. Remboursement complet en tout temps si ce n’est pas pour toi.`;
  }
  if (locale === 'zh') return `首年价格，之后按${regular} 续订。不合适可随时全额退款。`;
  return `First-year price. Renews at ${regular}. Full refund anytime if it’s not for you.`;
}

export function holidayCardLede(locale: Locale): string {
  if (locale === 'fr') return 'Inscris\u2011toi d\u2019ici le 31 décembre.';
  if (locale === 'zh') return '12 月 31 日前加入。';
  return 'Join by Dec 31.';
}

/** The When you renew card. Same line the Cyber Monday fine print already uses. */
/** The refund FAQ answer, split so the address stays one string. */
export function promoRefundAnswer(locale: Locale): { before: string; after: string } {
  if (locale === 'fr') {
    return {
      before: "Oui, n'importe quand. Écris à ",
      after: " et on te rembourse et on met fin à l'abonnement.",
    };
  }
  if (locale === 'zh') {
    return {
      before: '可以，随时都行。写到 ',
      after: '，我们退款并结束会员。',
    };
  }
  return {
    before: 'Yes, any time. Email ',
    after: ' and we\u2019ll refund you and end the membership.',
  };
}

export function billedOnceAYear(locale: Locale): string {
  if (locale === 'fr') return 'Facturé une fois par année.';
  if (locale === 'zh') return '每年结算一次。';
  return 'Billed once a year.';
}

export function whatHaleDoesHeading(locale: Locale): string {
  if (locale === 'fr') return 'Ce que Hale fait';
  if (locale === 'zh') return 'Hale 做什么';
  return 'What Hale does';
}

export function whatHaleDoesBody(locale: Locale): string {
  if (locale === 'fr') {
    return "Hale trouve de vrais cours et des plans près de toi, par texto. Envoie un dépliant ou une capture d'écran et il garde les dates. Avec ton accord, il les inscrit, et ensuite le plan reste avec tout le monde dans la conversation.";
  }
  if (locale === 'zh') {
    return 'Hale 用短信帮你找附近真实的课程和安排。发一张传单或截图，它会记下日期。经你同意，它帮他们报名，然后这个计划会一直留在聊天里。';
  }
  return 'Hale finds real classes and plans near you, by text. Send a flyer or a screenshot and it keeps the dates. With your ok, it signs them up, and then the plan stays with everyone in the chat for good.';
}

export function holidayMaxCta(locale: Locale, saleLabel: string): string {
  const price = promoPriceLabel(locale, saleLabel);
  if (locale === 'fr') return `Prends\u00A0Max,\u00A0${price.replaceAll(' ', '\u00A0')}`;
  if (locale === 'zh') return `开通 Max，${price}`;
  return `Get Max at ${price}`;
}

/**
 * Phone hero label under 380px. The amount is the live sale price (`$99/yr`),
 * written the way that locale already writes a price.
 */
export function heroCompactButton(locale: Locale, plan: 'max' | 'plus', saleLabel: string): string {
  const amount = saleLabel.match(/\$(\d+)/)?.[1] ?? '';
  const name = plan === 'max' ? 'Max' : 'Plus';
  if (locale === 'fr') return `Prends ${name} · ${amount} $`;
  if (locale === 'zh') return `开通 ${name} · $${amount}`;
  return `Get ${name} · $${amount}`;
}

/** The phone buy bar. The price is written beside the plan name, not in this label. */
export function pricingBarGetMax(locale: Locale): string {
  if (locale === 'fr') return 'Prends Max';
  if (locale === 'zh') return '开通 Max';
  return 'Get Max';
}

/** Shown on a checkout control from the moment it is pressed until Stripe opens. */
export function openingCheckoutLabel(locale: Locale): string {
  if (locale === 'fr') return 'On ouvre le paiement…';
  if (locale === 'zh') return '正在打开付款…';
  return 'Opening checkout…';
}

export function whenYouRenewHeading(locale: Locale): string {
  if (locale === 'fr') return 'Quand tu renouvelles';
  if (locale === 'zh') return '续订时';
  return 'When you renew';
}

/**
 * The date phrase in the zh /pricing hero lede. Rendered nowrap so a phone
 * line cannot break inside 加入. Wording is unchanged.
 */
export const ZH_PRICING_LEDE_JOIN = '12\u00A0月\u00A031\u00A0日前加入';

/** Split that phrase out of a zh lede so the page can keep it on one line. */
export function splitZhPricingLedeJoin(
  lede: string,
): { before: string; phrase: string; after: string } | null {
  const index = lede.indexOf(ZH_PRICING_LEDE_JOIN);
  if (index < 0) return null;
  return {
    before: lede.slice(0, index),
    phrase: ZH_PRICING_LEDE_JOIN,
    after: lede.slice(index + ZH_PRICING_LEDE_JOIN.length),
  };
}

/**
 * The /pricing lede. Sale prices are first-year prices; each plan then renews
 * at its regular price, named here.
 */
export function holidayPricingLede(
  locale: Locale,
  plusLabel: string,
  maxLabel: string,
  plusRegularLabel: string,
  maxRegularLabel: string,
): string {
  const plus = promoPriceLabel(locale, plusLabel);
  const max = promoPriceLabel(locale, maxLabel);
  const plusRegular = promoPriceLabel(locale, plusRegularLabel);
  const maxRegular = promoPriceLabel(locale, maxRegularLabel);
  if (locale === 'fr') {
    return `Plus coûte ${plus} et Max coûte ${max} la première année, puis ils se renouvellent au prix habituel\u00A0: ${plusRegular} et ${maxRegular}. Inscris\u2011toi d\u2019ici le 31\u00A0décembre. Remboursement complet en tout temps si ce n\u2019est pas pour toi.`;
  }
  if (locale === 'zh') {
    return `首年 Plus ${plus}，Max ${max}，之后按常规价格续订：Plus ${plusRegular}，Max ${maxRegular}。${ZH_PRICING_LEDE_JOIN}。不合适可随时全额退款。`;
  }
  return `Plus is ${plus} and Max is ${max} for the first year, then they renew at the regular price: ${plusRegular} and ${maxRegular}. Join by Dec\u00A031. ${FOUNDING_REFUND_LINE}`;
}

export function holidayTierTag(locale: Locale, cyberMonday: boolean): string {
  const name = promoSaleLabel(locale, cyberMonday);
  if (locale === 'fr') return `${name} : inscris\u2011toi d\u2019ici le 31 décembre.`;
  if (locale === 'zh') return `${name}：12 月 31 日前加入。`;
  return `${name}: join by Dec 31.`;
}

export function holidayMaxFor(locale: Locale, saleLabel: string): string {
  const price = promoPriceLabel(locale, saleLabel);
  if (locale === 'fr') return `Max à ${price}.`;
  if (locale === 'zh') return `Max ${price}。`;
  return `Max for ${price}.`;
}

export function holidayMaxHeadline(locale: Locale, saleLabel: string): string {
  const name = promoSaleLabel(locale, false);
  const price = promoPriceLabel(locale, saleLabel);
  if (locale === 'fr') return `${name}\u00A0: Max à ${price}.`;
  if (locale === 'zh') return `${name}：Max ${price}。`;
  return `${name}: Max for ${price}.`;
}

/** Both sides of the pricing headline test. `control` is the page without it. */
export function pricingHeadlines(
  locale: Locale,
  saleLabel: string,
): Record<PricingHeadline, string> {
  return {
    control: holidayMaxHeadline(locale, saleLabel),
    mental_load: mentalLoadMaxHeadline(locale, saleLabel),
  };
}

function mentalLoadMaxHeadline(locale: Locale, _saleLabel: string): string {
  if (locale === 'fr') return 'Tu dis oui, Hale inscrit.';
  if (locale === 'zh') return '你说可以，Hale 帮你报名。';
  return 'You say yes, Hale signs up.';
}

export function holidayCloseSub(locale: Locale, plusLabel: string): string {
  const name = promoSaleLabel(locale, false);
  const plus = promoPriceLabel(locale, plusLabel);
  if (locale === 'fr') {
    return `${name}. Plus coûte ${plus} la première année. Inscris\u2011toi d\u2019ici le 31 décembre.`;
  }
  if (locale === 'zh') return `${name}。首年 Plus ${plus}。12 月 31 日前加入。`;
  return `${name}. Plus is ${plus} for the first year. Join by Dec 31.`;
}

export function holidayYearlyNote(locale: Locale): string {
  if (locale === 'fr') {
    return "Plus et Max sont facturés à l'année. Les prix des soldes valent pour la première année des familles qui s'inscrivent d'ici le 31 décembre. Ensuite, chaque forfait se renouvelle au prix habituel.";
  }
  if (locale === 'zh') {
    return 'Plus 和 Max 按年计费。特惠价是 12 月 31 日前加入的家庭的首年价格，之后每个方案按常规价格续订。';
  }
  return 'Plus and Max are billed yearly. Sale prices are first-year prices for families who join by Dec 31. After the first year, each plan renews at its regular price.';
}

/**
 * The sale card's fine print, on the home page and /pricing. Sale prices are
 * first-year prices; it names the regular price each plan renews at.
 */
export function promoFinePrint(
  locale: Locale,
  cyberMonday: boolean,
  regular: { plusLabel: string; maxLabel: string },
): string {
  if (cyberMonday) return billedOnceAYear(locale);
  const plus = promoPriceLabel(locale, regular.plusLabel);
  const max = promoPriceLabel(locale, regular.maxLabel);
  if (locale === 'fr') {
    return `Facturé une fois par année. Les prix des soldes valent pour la première année des familles qui s'inscrivent d'ici le 31 décembre 2026. Ensuite, Plus se renouvelle à ${plus} et Max à ${max}.`;
  }
  if (locale === 'zh') {
    return `每年结算一次。特惠价是 2026 年 12 月 31 日前加入的家庭的首年价格。之后 Plus 按${plus} 续订，Max 按${max} 续订。`;
  }
  return `Billed once a year. Sale prices are first-year prices for families who join by Dec 31, 2026. After that, Plus renews at ${plus} and Max at ${max}.`;
}

export function promoTextStart(locale: Locale): string {
  if (locale === 'fr') return 'Écris à Hale pour commencer';
  if (locale === 'zh') return '给 Hale 发消息，开始';
  return 'Text Hale to start';
}

export function promoTextHale(locale: Locale): string {
  if (locale === 'fr') return 'Texte Hale';
  if (locale === 'zh') return '给 Hale 发 iMessage';
  return 'Text Hale';
}

export function promoChips(locale: Locale): readonly string[] {
  if (locale === 'fr') return ['Connaît ta famille', 'Trouve ce qui convient', 'Tient les groupes'];
  if (locale === 'zh') return ['了解你的家庭', '找到合适的', '管这些家长群'];
  return ['Knows your family', 'Finds a fit', 'Runs group chats'];
}
