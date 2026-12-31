// Provide a dummy DATABASE_URL so importing modules that read env at load time
// doesn't require real infrastructure. Tests inject their own db handle.
process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';

// Opt-out readings are an HMAC under APP_ENCRYPTION_KEY. readReplyOnce hashes
// the text before the scripted reader runs, so a suite with no key throws on
// every inbound. 32 bytes, base64, the same shape production supplies. A test
// that asserts the missing-key error clears this itself.
process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');

// Removed, not vi.stubEnv and not '': unstubAllEnvs restores whatever a later stub
// captured, which is already absent, and the worker env schema rejects an empty
// string. Assigning undefined would store the string "undefined". No test can bring
// a live key back.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.ANTHROPIC_API_KEY;
// The all-flags job turns AUTO_REGISTRATION_ENABLED on. The lane then fetches a
// registration page. The suite stays on today's path unless a test sets the flag.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.AUTO_REGISTRATION_ENABLED;
// A shell export must not flip the suite onto Bedrock or a different grader.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.LLM_PROVIDER;
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.EVAL_LLM_PROVIDER;
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.EVAL_GRADER_MODEL;
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.BEDROCK_INFERENCE_GEO;
for (const key of [
  'MODEL_ROUTES',
  'EVAL_GRADER_PROVIDER',
  'EVAL_GEMINI_MODEL',
  'EVAL_GEMINI_PRO_MODEL',
  'TRIAGE_RELEVANCE_MIN_CONFIDENCE',
  'GEMINI_API_KEY',
  'OPENAI_COMPAT_BASE_URL',
  'OPENAI_COMPAT_MODEL',
  'MODEL_CIRCUIT_FAILURES',
  'MODEL_CIRCUIT_COOLDOWN_MS',
]) {
  delete process.env[key];
}
for (const key of Object.keys(process.env)) {
  if (
    key.startsWith('MODEL_ROUTE_') ||
    key.startsWith('MODEL_FALLBACK_') ||
    key.startsWith('MODEL_ESCALATE_') ||
    key.startsWith('BEDROCK_AWS_')
  ) {
    delete process.env[key];
  }
}

// Gemini is the default client, and construction throws when the key is absent.
// This is not a live key. A test that asserts the missing-key error deletes it.
process.env.GEMINI_API_KEY = 'AQ.test-vitest-placeholder';
// A connection failure counts toward the breaker. Three of them skip Gemini, and
// Bedrock is not configured in this suite, so the next call would throw
// "AWS_REGION is not set" instead of the connection error the test asserts.
process.env.MODEL_CIRCUIT_FAILURES = '1000000';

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
import { setSharedClaimKindReader } from '~/lib/channel/reconcile/claim-kind';
import { setSharedSpokenLineWriter } from '~/lib/channel/spoken-line';
import { setSharedSignupClaimReader } from '~/lib/channel/signup-claim-read';
import { scriptedClaimKindReader } from '~/lib/testing/claim-kind-reader.fixture';
import { scriptedSignupClaimReader } from '~/lib/testing/signup-claim-reader.fixture';
import { scriptedSpokenLineWriter } from '~/lib/testing/spoken-line.fixture';

setSharedOptOutReader(scriptedOptOutReader);
installStubbedDutyJudge();
setSharedSpokenLineWriter(scriptedSpokenLineWriter);
setSharedClaimKindReader(scriptedClaimKindReader);
setSharedSignupClaimReader(scriptedSignupClaimReader);
setSharedRecMorningReader(scriptedRecMorningReader);
setSharedRecMorningTopicPicker(scriptedRecMorningTopicPicker);

// VIL-758: with CONNECT_LINK_FAMILY_ENABLED on (the flags-on run), the outbound door asks db()
// before every send, and db() has nothing behind it here. connect-link-family.pglite.test.ts
// has a database and takes the real one back.
vi.mock('~/lib/integrations/held-reply', async (load) => ({
  ...(await load<typeof import('~/lib/integrations/held-reply')>()),
  endHeldConsentsAt: async () => true,
}));

// The placeholder key lets a client construct. It must not leave the process.
// A test that injects `fetch` on the client, or replaces global fetch, still
// owns that call. Model hosts fail here as a connection error, with no live key.
const realFetch = globalThis.fetch.bind(globalThis);

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isBlockedModelHost(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname;
  } catch {
    return false;
  }
  return (
    host === 'generativelanguage.googleapis.com' ||
    host === 'api.anthropic.com' ||
    host === 'ai-gateway.vercel.sh' ||
    host.startsWith('bedrock-runtime.')
  );
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (isBlockedModelHost(requestUrl(input))) {
    throw new TypeError('fetch failed');
  }
  return realFetch(input, init);
}) as typeof fetch;
