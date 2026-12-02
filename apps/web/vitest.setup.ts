// Provide a dummy DATABASE_URL so importing modules that read env at load time
// doesn't require real infrastructure. Tests inject their own db handle.
process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';

// Removed, not vi.stubEnv and not '': unstubAllEnvs restores whatever a later stub
// captured, which is already absent, and the worker env schema rejects an empty
// string. Assigning undefined would store the string "undefined". No test can bring
// a live key back.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.ANTHROPIC_API_KEY;

// The claim reader enforces by default in production, and it is a real model call
// (rule #8: no mock). A test that is about it hands a scripted reader or sets the mode;
// gate.pglite.test.ts deletes this to pin the production default.
process.env.CLAIM_READER_MODE ??= 'off';

// #868: keywords.ts is gone; stop/start is a model read. Every test gets the scripted
// reader unless it hands its own (deps.optOutReader) or installs another.
import { vi } from 'vitest';
import { installStubbedDutyJudge } from '~/lib/channel/coparent/duty/scope.fixture';
import { setSharedOptOutReader } from '~/lib/channel/intake/opt-out-reader';
import { scriptedOptOutReader } from '~/lib/channel/intake/scripted-opt-out-reader.fixture';
import { setSharedRecMorningReader } from '~/lib/channel/rec-morning/read';
import { scriptedRecMorningReader } from '~/lib/channel/rec-morning/scripted-reader.fixture';
import { scriptedRecMorningTopicPicker } from '~/lib/channel/rec-morning/scripted-topic-picker.fixture';
import { setSharedRecMorningTopicPicker } from '~/lib/channel/rec-morning/topic';
import { setSharedSpokenLineWriter } from '~/lib/channel/spoken-line';
import { scriptedSpokenLineWriter } from '~/lib/testing/spoken-line.fixture';

setSharedOptOutReader(scriptedOptOutReader);
installStubbedDutyJudge();
setSharedSpokenLineWriter(scriptedSpokenLineWriter);
setSharedRecMorningReader(scriptedRecMorningReader);
setSharedRecMorningTopicPicker(scriptedRecMorningTopicPicker);

// VIL-758: with CONNECT_LINK_FAMILY_ENABLED on (the flags-on run), the outbound door asks db()
// before every send, and db() has nothing behind it here. connect-link-family.pglite.test.ts
// has a database and takes the real one back.
vi.mock('~/lib/integrations/held-reply', async (load) => ({
  ...(await load<typeof import('~/lib/integrations/held-reply')>()),
  endHeldConsentsAt: async () => true,
}));
