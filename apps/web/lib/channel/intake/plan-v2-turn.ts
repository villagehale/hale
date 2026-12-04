import { AsyncLocalStorage } from 'node:async_hooks';
import { firstTextCityAgesEnabled } from './first-touch-place';

/**
 * One read of FIRST_TEXT_CITY_AGES_ENABLED for a whole inbound.
 *
 * The first text asks the city and the kids' ages (VIL-915, #1559). That used to
 * ride plan v2, which stays dark until Dec 15. The flag is its own light now
 * (VIL-948), so a city opener can ship before the plan flip. Billing still reads
 * plan v2 on its own. The read is cached on the inbound: the machine, the voice
 * schema, and the scripted stand-in all ask, and they must agree.
 */
const inbound = new AsyncLocalStorage<boolean>();

/** Run one inbound with a single city-ages read. Nested binds keep the outer read. */
export function bindFirstTextInbound<T>(run: () => Promise<T>): Promise<T> {
  const held = inbound.getStore();
  if (held !== undefined) return run();
  return inbound.run(firstTextCityAgesEnabled(), run);
}

/**
 * Whether this inbound asks the city and the kids' ages. Inside
 * {@link bindFirstTextInbound} the answer is the read from the start of the
 * turn. Outside one (a schema built in a test) it reads the flag directly.
 */
export function firstTextCityAgesForInbound(): boolean {
  return inbound.getStore() ?? firstTextCityAgesEnabled();
}
