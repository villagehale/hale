import {
  ATTRIBUTION_KEYS,
  ATTRIBUTION_VALUE_MAX,
  JOIN_CAPABILITY,
  SOURCE_VENUES,
  UNSAFE_ATTRIBUTION_VALUE,
  isPartnerSourceCode,
} from '@hale/types';
import { ATTRIBUTION_STORAGE_KEY } from '~/lib/analytics/attribution';
import { SOURCE_CODE_PARAMS, SOURCE_CODE_STORAGE_KEY } from '~/lib/analytics/source-code';
import { SOURCE_CODE_MAX_LENGTH, SOURCE_CODE_PATTERN } from '~/lib/text-entry';
import {
  CHECKOUT_EARLY_FIELD,
  CHECKOUT_TAP_FIELD,
  REPEAT_TAP_MS,
  TAP_READY_ATTRIBUTE,
} from './checkout-client';

/**
 * What an early tap carries: the tab's first-touch attribution (attribution.ts keeps it in
 * sessionStorage, so an ad visitor who reached /pricing from the homepage still has it), then
 * the page's address, first touch winning, cleaned as the hydrated button cleans it. The card code is not in it: that button never takes it from a `source_code` in the
 * address, and the script reads it where that button does (source-code.ts). `country` is
 * what a Preview visitor picks a price with, and Production does not read it.
 */
const CARRIED = [...ATTRIBUTION_KEYS.filter((key) => key !== 'source_code'), 'country'];

/** Partner keys of {@link SOURCE_VENUES}. `?code=` is a source only for one of these. */
const PARTNER_SOURCE_CODES = Object.keys(SOURCE_VENUES).filter((code) => isPartnerSourceCode(code));

/**
 * A sale button is a link until React has hydrated it, and following that link creates
 * nothing: the visitor lands back on /pricing. This answers such a tap with the POST the
 * hydrated button sends. It is inline, so it listens before the button is drawn, on a
 * page whose script files are still loading or never arrive.
 *
 * Once it has answered one, it answers every tap on this page. Its form post is already on
 * the way to Stripe, so the last plan tapped is the one that opens only if that plan is a
 * form post too, and a second tap on the same plan is the same tap.
 */
export const EARLY_TAP_SCRIPT = `(function () {
  var open = null;
  addEventListener('pagehide', function () { open = null; });
  addEventListener('click', function (event) {
    if (!(event.target instanceof Element)) return;
    var link = event.target.closest('a[data-cta="promo_cta_click"]');
    if (!link) return;
    if (link.hasAttribute('${TAP_READY_ATTRIBUTE}') && open === null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var path = link.getAttribute('href');
    var now = Date.now();
    if (open === null || open.path !== path) {
      var id = String(now);
      crypto.getRandomValues(new Uint8Array(16)).forEach(function (byte) {
        id += (byte + 256).toString(16).slice(1);
      });
      var search = new URLSearchParams(location.search);
      var first = new URLSearchParams();
      try { first = new URLSearchParams(sessionStorage.getItem('${ATTRIBUTION_STORAGE_KEY}') || ''); } catch (refused) {}
      var action = path;
      ${JSON.stringify(CARRIED)}.forEach(function (key) {
        var value = (first.get(key) || search.get(key) || '').trim().slice(0, ${ATTRIBUTION_VALUE_MAX});
        if (value && !${UNSAFE_ATTRIBUTION_VALUE}.test(value)) {
          action += '&' + key + '=' + encodeURIComponent(value);
        }
      });
      var seen = [];
      try { seen.push(sessionStorage.getItem('${SOURCE_CODE_STORAGE_KEY}')); } catch (refused) {}
      var partners = ${JSON.stringify(PARTNER_SOURCE_CODES)};
      ${JSON.stringify(SOURCE_CODE_PARAMS)}.forEach(function (key) {
        var value = search.get(key);
        if (key === 'code') {
          if (typeof value === 'string' && partners.indexOf(value.toLowerCase()) !== -1) {
            seen.push(value);
          }
          return;
        }
        seen.push(value);
      });
      if (search.get('utm_source') === 'poster') seen.push(search.get('utm_campaign'));
      var card = seen.map(function (code) {
        return typeof code === 'string' ? code.toLowerCase() : code;
      }).find(function (code) {
        return code && code.length <= ${SOURCE_CODE_MAX_LENGTH} && ${SOURCE_CODE_PATTERN}.test(code);
      });
      if (card && !${JOIN_CAPABILITY}.test(card)) action += '&source_code=' + card;
      open = { path: path, action: action, id: id };
    } else if (now - open.at < ${REPEAT_TAP_MS}) {
      return;
    }
    open.at = now;
    var form = document.createElement('form');
    form.method = 'post';
    form.action = open.action;
    form.hidden = true;
    [['${CHECKOUT_TAP_FIELD}', open.id], ['${CHECKOUT_EARLY_FIELD}', '1']].forEach(function (pair) {
      var field = document.createElement('input');
      field.type = 'hidden';
      field.name = pair[0];
      field.value = pair[1];
      form.appendChild(field);
    });
    document.body.appendChild(form);
    form.submit();
  }, true);
})();`;
