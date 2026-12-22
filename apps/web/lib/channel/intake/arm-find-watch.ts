import type { AgentClient } from '@hale/agent';
import type { Database } from '@hale/db';
import { bindActivityReader, productionActivityFamilyReader } from '~/lib/channel/activity/reader';
import { buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import { type SpotWatchIntent, armWatchedSpot } from '~/lib/channel/spots/store';
import { MINT_FETCH_TIMEOUT_MS, watchForOpeningTool } from '~/lib/channel/spots/tool';
import { countFamilyLiveWatches, familyHasLiveSpotWatch } from '~/lib/channel/watches/live-count';
import { createLiveClassAvailabilityReader } from '~/lib/registration/class-availability';
import { createFetchBody } from '~/lib/registration/verify-sweep';

/**
 * Intake has no watch tool. When the reply names a full class's ref, this runs
 * the same checks the coach verb runs, then writes the row against the message
 * that was just sent. A refusal is logged and the reply still stands: the log
 * names that nothing is being watched (rule #11).
 */
export function armFindWatchFor(database: Database, client: AgentClient) {
  return async (watch: {
    familyId: string;
    parentUserId: string;
    url: string;
    label: string;
    parentWords: string;
    pages: readonly { title: string; url: string }[];
    channelMessageId: string | null;
    now: Date;
  }): Promise<void> => {
    const gate = buildOutboundGatePorts(database);
    let intent: SpotWatchIntent | null = null;
    const tool = watchForOpeningTool({
      fetchBody: createFetchBody(MINT_FETCH_TIMEOUT_MS),
      reader: bindActivityReader(database, productionActivityFamilyReader(), {
        adult: watch.parentUserId,
      }),
      watchConsentGranted: gate.spotWatchConsentGranted ?? gate.watchConsentGranted,
      readClassAvailability: createLiveClassAvailabilityReader(client, MINT_FETCH_TIMEOUT_MS),
      parentWords: watch.parentWords,
      linksThisTurn: () => watch.pages,
      countLiveWatches: (familyId) => countFamilyLiveWatches(database, familyId),
      hasLiveSpotWatch: (familyId, sourceUrl) =>
        familyHasLiveSpotWatch(database, familyId, sourceUrl),
      onWatch: (next) => {
        intent = next;
      },
    });
    const label = watch.label.replace(/\s+/g, ' ').trim().slice(0, 40) || 'class';
    try {
      await tool.handler(
        { url: watch.url, label },
        { familyId: watch.familyId, actor: watch.parentUserId },
      );
    } catch (err) {
      console.error(
        { familyId: watch.familyId, err: err instanceof Error ? err.name : 'unknown' },
        'intake: watch tool refused, nothing armed',
      );
      return;
    }
    if (!intent) {
      console.error({ familyId: watch.familyId }, 'intake: watch tool armed nothing');
      return;
    }
    const armed = await armWatchedSpot(database, {
      familyId: watch.familyId,
      parentUserId: watch.parentUserId,
      intent,
      channelMessageId: watch.channelMessageId,
      now: watch.now,
    });
    if (armed.status !== 'armed' && armed.status !== 'already_watching') {
      console.error(
        { familyId: watch.familyId, status: armed.status },
        'intake: watch row was not written',
      );
    }
  };
}
