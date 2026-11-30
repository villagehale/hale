import { beforeEach, expect, it, vi } from 'vitest';
import { linqInboundDeps } from './deps';

const { capture } = vi.hoisted(() => ({ capture: vi.fn(async () => 'not_configured') }));
vi.mock('~/lib/analytics/server-capture', () => ({ captureInboundRouted: capture }));
vi.mock('~/lib/channel/inbound-deps', () => ({
  buildIntakeDeps: vi.fn(),
  enqueueChannelMessageReceived: vi.fn(),
}));
vi.mock('~/lib/db', () => ({ db: () => ({}) }));

/** VIL-777 · every counted drop is one log line too, whichever path counted it. */
const infos: unknown[][] = [];
beforeEach(() => {
  infos.length = 0;
  vi.spyOn(console, 'info').mockImplementation((...args) => {
    infos.push(args);
  });
});

it('logs why an inbound was dropped, as a word from the closed set', async () => {
  const { countOutcome } = linqInboundDeps();
  await countOutcome('ignored', 'email_handle');
  await countOutcome('duplicate');
  await countOutcome('ignored', 'parent@example.com' as never);
  await countOutcome(...(['ignored'] as never));

  expect(infos).toEqual(
    [
      { outcome: 'ignored', reason: 'email_handle' },
      { outcome: 'duplicate', reason: 'duplicate' },
      { outcome: 'ignored', reason: 'unclassified' },
      { outcome: 'ignored', reason: 'unclassified' },
    ].map((fields) => [fields, 'inbound dropped']),
  );
  expect(capture.mock.calls).toContainEqual(['imessage', 'ignored', 'email_handle']);
});

it('logs no drop for a text Hale took', async () => {
  await linqInboundDeps().countOutcome('intake');
  expect(infos).toEqual([]);
  expect(capture).toHaveBeenLastCalledWith('imessage', 'intake');
});
