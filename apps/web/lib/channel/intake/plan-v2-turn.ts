/**
 * One plan_v2 read per inbound message.
 *
 * The switch is `planV2Enabled` in `@hale/flags`: the Global Config item
 * `plan-v2`, with the env kill and the exact-`true` fallback that reader
 * already defines. Calling it again on the same message awaits the same read,
 * so a turn that speaks twice does not fetch the item twice.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { planV2Enabled } from '@hale/flags';

interface InboundRead {
  pending: Promise<boolean> | null;
}

const inbound = new AsyncLocalStorage<InboundRead>();

/** Bind the read for one inbound. Nested binds keep the outer read. */
export function bindPlanV2Inbound<T>(run: () => Promise<T>): Promise<T> {
  if (inbound.getStore()) return run();
  return inbound.run({ pending: null }, run);
}

/** The flags reader for this inbound, started at most once. */
export function planV2ForInbound(): Promise<boolean> {
  const box = inbound.getStore();
  if (!box) return planV2Enabled();
  box.pending ??= planV2Enabled();
  return box.pending;
}
