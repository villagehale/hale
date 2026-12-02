// config.ts allows a missing DATABASE_URL at import (Preview web builds load
// the worker with no URL). The dummy stays so a test that opens the pool has
// a stable non-server value instead of taking the unconfigured branch.
process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';
process.env.NODE_ENV ??= 'test';

// Removed, not vi.stubEnv and not '': unstubAllEnvs restores whatever a later stub
// captured, which is already absent, and the worker env schema rejects an empty
// string. Assigning undefined would store the string "undefined". No test can bring
// a live key back.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.ANTHROPIC_API_KEY;
