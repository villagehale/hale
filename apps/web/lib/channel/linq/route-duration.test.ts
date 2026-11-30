import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { LINQ_INBOUND_MAX_DURATION_SECONDS } from './signature';

/** A turn whose owner may still be running is never taken over, so the age it is judged by
 * must be the function's real life (VIL-777). */
it('the inbound route lives exactly as long as a claimed turn is believed to', () => {
  const route = readFileSync(
    resolve(import.meta.dirname, '../../../app/api/channels/linq/inbound/route.ts'),
    'utf8',
  );
  expect(/export const maxDuration = (\d+);/.exec(route)?.[1]).toBe(
    String(LINQ_INBOUND_MAX_DURATION_SECONDS),
  );
});
