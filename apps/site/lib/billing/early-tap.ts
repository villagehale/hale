import { ATTRIBUTION_KEYS } from '@hale/types';
import { CHECKOUT_TAP_FIELD, REPEAT_TAP_MS, TAP_READY_ATTRIBUTE } from './checkout-client';

/**
 * What an early tap carries from the page's address. The card code is not in it: the
 * hydrated button reads that one from the site's own tag. `country` is what a Preview
 * visitor picks a price with, and Production does not read it.
 */
const CARRIED = [...ATTRIBUTION_KEYS.filter((key) => key !== 'source_code'), 'country'];

/**
 * A sale button is a link until React has hydrated it, and following that link creates
 * nothing: the visitor lands back on /pricing. This answers such a tap with the POST the
 * hydrated button sends. It is inline, so it listens before the button is drawn, on a
 * page whose script files are still loading or never arrive.
 *
 * A tap it answered stays its own. The second one, on a page that hydrated meanwhile,
 * sends the same id again and Stripe answers with the same session.
 */
export const EARLY_TAP_SCRIPT = `(function () {
  var open = null;
  addEventListener('pagehide', function () { open = null; });
  addEventListener('click', function (event) {
    if (!(event.target instanceof Element)) return;
    var link = event.target.closest('a[data-cta="promo_cta_click"]');
    if (!link) return;
    var path = link.getAttribute('href');
    var repeat = open !== null && open.path === path;
    if (link.hasAttribute('${TAP_READY_ATTRIBUTE}') && !repeat) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var now = Date.now();
    if (repeat && now - open.at < ${REPEAT_TAP_MS}) return;
    if (!repeat) {
      var id = String(now);
      crypto.getRandomValues(new Uint8Array(16)).forEach(function (byte) {
        id += (byte + 256).toString(16).slice(1);
      });
      open = { path: path, id: id };
    }
    open.at = now;
    var search = new URLSearchParams(location.search);
    var form = document.createElement('form');
    form.method = 'post';
    form.action = ${JSON.stringify(CARRIED)}.reduce(function (action, key) {
      var value = search.get(key);
      return value ? action + '&' + key + '=' + encodeURIComponent(value) : action;
    }, path);
    form.hidden = true;
    var field = document.createElement('input');
    field.type = 'hidden';
    field.name = '${CHECKOUT_TAP_FIELD}';
    field.value = open.id;
    form.appendChild(field);
    document.body.appendChild(form);
    form.submit();
  }, true);
})();`;
