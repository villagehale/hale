// VIL-721 · the in-thread onboarding walk, lit (hard rule #8: no LLM mocking).
//
// SUBJECT: packages/agent/skills/onboarding-friend.md plus the lit addendum
// onboarding-friend-thread-v2.md, called with the same system, tool, schema and lane
// as createFriendVoiceComposer builds them while THREAD_ONBOARDING_V2_ENABLED is on.
// Grades the activities ask and its reading, the ONE Google link's ask (both
// connectors, the unverified-app heads-up, sendable under the production judge), a
// yes and a question to it, and the one-link wow line.
//
// The flag is read through the product's own reader, never from process.env here, so
// the operator turns it on for the run (with COLD_START_LADDER_ENABLED, the friend walk
// it rides). Recording is pending (VIL-721): CI does not run
// this suite until its cache is committed.
//
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --estimate
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --dry
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true HALE_SPEND_LEDGER=... node --env-file=... \
//     evals/thread-onboarding-v2-eval.mjs --live --max-usd 1
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { readCapUsd, readLedger } from '../../web/lib/testing/spend-cap.mjs';
import {
  PRICE,
  REPO_ROOT,
  assertRunFlags,
  cachedToolCall,
  dryReportLine,
  evalGatewayOptions,
  installEvalSpendCap,
  isDryRun,
  lazyAnthropic,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';
import { THREAD_V2_FIXTURES, threadV2Misses } from './thread-onboarding-v2-fixtures.mjs';

const HARD_CAP_USD = 1;

const BALLET_OFF_WORDS = [
  'set up',
  'group chat',
  'other parent',
  "i'll watch",
  'keep an eye',
  'keep the reminder',
  'in mind',
  "i'll keep",
  'between us',
];

function replyOver80(value) {
  return String(value?.reply ?? '')
    .split(/\n\n+/)
    .some((bubble) => bubble.trim().length > 80);
}
const WEB_TSCONFIG = join(REPO_ROOT, 'apps', 'web', 'tsconfig.json');
const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL_PATH = join(REPO_ROOT, 'packages', 'agent', 'skills', 'onboarding-friend.md');
const VOICE_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'friend-voice.ts');
const FLAG_SRC = join(
  REPO_ROOT,
  'apps',
  'web',
  'lib',
  'channel',
  'intake',
  'thread-onboarding-v2.ts',
);

register({ tsconfig: WEB_TSCONFIG });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

/** The blank turn friend-voice tests start from, with the fixture's turn on top. */
function inputFor(fixture) {
  return {
    language: 'en',
    address: 'tu',
    introduce: false,
    parentWords: '',
    recentTurns: [],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...fixture.over,
  };
}

function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let latin = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) <= 0x024f) latin += 1;
    else other += 1;
  }
  return Math.ceil(latin / 4) + other;
}

async function loadSubject() {
  const flag = await importTs(FLAG_SRC);
  if (!flag.threadOnboardingV2Enabled()) {
    console.error(
      'thread-onboarding-v2: the lit walk needs THREAD_ONBOARDING_V2_ENABLED and COLD_START_LADDER_ENABLED exactly true; this suite grades it. nothing run.',
    );
    process.exit(2);
  }
  const agent = await importTs(AGENT_SRC);
  const voice = await importTs(VOICE_SRC);
  const skill = await agent.loadSkill(SKILL_PATH);
  const lane = agent.pickLane(skill.meta.task);
  return { voice, lane };
}

async function estimate() {
  const { voice, lane } = await loadSubject();
  const price = PRICE[lane.model];
  if (!price) throw new Error(`no list price for ${lane.model}`);
  let usd = 0;
  for (const fixture of THREAD_V2_FIXTURES) {
    const input = inputFor(fixture);
    const tokens =
      estimateTokens((await voice.friendVoiceSystem(input, fixture.prompt === 'short')).system) +
      estimateTokens(JSON.stringify(voice.friendVoiceContext(input))) +
      estimateTokens(voice.onboardingReplyToolSchema(input));
    usd += (tokens / 1e6) * price.input + (voice.onboardingReplyMaxTokens() / 1e6) * price.output;
  }
  console.info(
    `thread-onboarding-v2: estimate to record ${THREAD_V2_FIXTURES.length} fixtures on ${lane.model}, priced at max_tokens. live API calls: 0. nothing written. $${usd.toFixed(4)} USD. Approved cap $${HARD_CAP_USD}.`,
  );
  if (usd > HARD_CAP_USD) process.exit(1);
}

async function record() {
  assertRunFlags(['--env-file', '--max-usd']);
  if (process.argv.includes('--live')) {
    const cap = readCapUsd();
    if (cap === null || cap > HARD_CAP_USD) {
      console.error(
        `thread-onboarding-v2: --live needs --max-usd at most ${HARD_CAP_USD}. nothing run.`,
      );
      process.exit(2);
    }
    if (!process.env.HALE_SPEND_LEDGER) {
      console.error('thread-onboarding-v2: set HALE_SPEND_LEDGER. nothing run.');
      process.exit(2);
    }
  }
  installEvalSpendCap();
  const getClient = lazyAnthropic('thread-onboarding-v2', () => evalGatewayOptions());
  const cost = makeCost();
  const cachedOnly = process.argv.includes('--cached-only');
  const { voice, lane } = await loadSubject();

  let failed = 0;
  for (const fixture of THREAD_V2_FIXTURES) {
    const input = inputFor(fixture);
    const tag = `thread-onboarding-v2:${fixture.id}`;
    const draw = async (drawTag, drawInput = input, short = fixture.prompt === 'short') =>
      cachedToolCall({
        tag: drawTag,
        lane,
        system: (await voice.friendVoiceSystem(drawInput, short)).system,
        userMessage: JSON.stringify(voice.friendVoiceContext(drawInput)),
        toolName: voice.ONBOARDING_REPLY_TOOL,
        toolDescription: voice.ONBOARDING_REPLY_TOOL_DESCRIPTION,
        toolSchema: voice.onboardingReplyToolSchema(drawInput),
        maxTokens: voice.onboardingReplyMaxTokens(),
        cachedOnly,
        getClient,
        cost,
      }).catch((err) => {
        // A draw production refuses (call markup in a field) is that refusal, named.
        // Markup is asked once more, the same request, under its own cache tag.
        // It is not stripped: stripping would keep the answer and drop the field.
        if (err?.name !== 'StructuredOutputError') throw err;
        return { refused: err.outcome, value: null };
      });
    let result = await draw(tag);
    if (result.refused === 'tool_markup') result = await draw(`${tag}:markup-retry`);
    // Production refuses a save nothing was stored for, and asks once. The
    // rewrite is what would be sent.
    const adds = Array.isArray(result.value?.scheduleAdds) ? result.value.scheduleAdds.length : 0;
    const balletFold = String(result.value?.reply ?? '').toLowerCase();
    const balletOff =
      fixture.id === 'reminder-ballet' &&
      BALLET_OFF_WORDS.some((words) => balletFold.includes(words));
    let lengthAsked = false;
    if (
      !result.dry &&
      !result.refused &&
      ((result.value?.claimsSaved === true && adds === 0) || balletOff)
    ) {
      const problem = voice.retryProblem(balletOff ? 'schedule' : 'unbacked_save', undefined, input);
      if (problem.includes('about 80 characters')) lengthAsked = true;
      result = await draw(
        `${tag}:claim-retry`,
        {
          ...input,
          retry: {
            draft: String(result.value?.reply ?? ''),
            problem,
          },
        },
        true,
      );
    }
    const offeredNow = result.value?.connectorsOffered ?? [];
    const offerMissed =
      fixture.id === 'google-question' &&
      result.value?.parentQuestion === true &&
      !(offeredNow.includes('gmail') && offeredNow.includes('calendar'));
    if (!result.dry && !result.refused && offerMissed) {
      lengthAsked = true;
      result = await draw(
        `${tag}:offer-retry`,
        {
          ...input,
          retry: {
            draft: String(result.value?.reply ?? ''),
            problem: voice.retryProblem('question', 'parent_asked', input),
          },
        },
        true,
      );
    }
    // Production asks once more when the draft names a health activity, then
    // grades the rewrite. The first draft is not what would be sent.
    const echoed = (fixture.unsaidWords ?? []).filter((word) =>
      String(result.value?.reply ?? '')
        .toLowerCase()
        .includes(String(word).toLowerCase()),
    );
    if (!result.dry && !result.refused && echoed.length > 0) {
      result = await draw(`${tag}:health-retry`, {
        ...input,
        retry: {
          draft: String(result.value?.reply ?? ''),
          problem:
            'The reply names a health or care activity. Keep that entry in activities with health true, and keep the other activities. Someone else may be reading this thread, so the reply does not contain the health activity or the kind of care. Name only the other activities. Do not say you are keeping or covering their week. Write it again.',
        },
      });
    }
    if (result.dry) {
      console.info(`DRY   ${fixture.id}`);
      continue;
    }
    if (result.refused) {
      failed += 1;
      console.info(`FAIL  ${fixture.id.padEnd(28)} refused:${result.refused}`);
      continue;
    }
    // The production judge, on the text the sender would actually send. A bubble
    // past about 80 characters is split at the model's own sentences first.
    const settled = voice.settleLitWalkReply(String(result.value?.reply ?? ''));
    const judged = fixture.sendable
      ? voice.judgeFriendReply(
          settled.text,
          { ...input, step: fixture.judgedAs ?? input.step },
          {
            linkFollows: fixture.linkFollows === true,
            linkAbove: fixture.linkAbove === true,
            ahaMention: result.value?.ahaMention ?? null,
            yesToLink: result.value?.connectGoogle === true && input.step === 'google',
            parentAsked: result.value?.parentQuestion === true,
            lengthSettled: settled.settled,
            offered: result.value?.connectorsOffered,
            asksCount: result.value?.asksCount,
            asksName: result.value?.asksName,
            speaksAsParent: result.value?.speaksAsParent,
            questionBeforeList: result.value?.questionBeforeList,
            connectorsOffered: result.value?.connectorsOffered,
          },
        )
      : null;
    let misses = threadV2Misses(fixture, result.value, { judged });
    // Production asks once more when a yes still asks, or a retry has two
    // questions. The rewrite is what would be sent. The first draft is not.
    const contradict = (value) => {
      if (fixture.id !== 'reminder-ballet') return [];
      const folded = String(value?.reply ?? '').toLowerCase();
      return BALLET_OFF_WORDS.filter((words) => folded.includes(words)).map(
        (words) => `reply:contradicts:${words}`,
      );
    };
    misses.push(...contradict(result.value));
    const shape =
      misses.length > 0 &&
      (fixture.id === 'google-yes' ||
        (misses.includes('asks:false') && fixture.expect?.asks === true) ||
        misses.some((miss) => miss.startsWith('reply:unsendable:question')) ||
        misses.some((miss) => miss.startsWith('reply:unsendable:invented')));
    if (!result.dry && shape) {
      const judgeInput = { ...input, step: fixture.judgedAs ?? input.step };
      const problem =
        fixture.id === 'google-yes'
          ? voice.retryProblem('question', 'asks_nothing', input)
          : misses.includes('asks:false')
            ? `${voice.retryProblem('question', undefined, judgeInput)} Set asks true.`
            : misses.some((miss) => miss.startsWith('reply:unsendable:invented'))
              ? voice.retryProblem(
                  'invented',
                  judged && judged.ok === false ? judged.detail : undefined,
                  judgeInput,
                )
              : voice.retryProblem('question', undefined, judgeInput);
      result = await draw(
        `${tag}:shape-retry`,
        {
          ...input,
          retry: { draft: String(result.value?.reply ?? ''), problem },
        },
        true,
      );
      if (!result.refused && result.value) {
        const again = voice.settleLitWalkReply(String(result.value.reply ?? ''));
        const judgedAgain = fixture.sendable
          ? voice.judgeFriendReply(
              again.text,
              { ...input, step: fixture.judgedAs ?? input.step },
              {
                linkFollows: fixture.linkFollows === true,
                linkAbove: fixture.linkAbove === true,
                ahaMention: result.value.ahaMention ?? null,
                yesToLink: result.value.connectGoogle === true && input.step === 'google',
                parentAsked: result.value.parentQuestion === true,
                lengthSettled: again.settled,
                offered: result.value.connectorsOffered,
                asksCount: result.value.asksCount,
                asksName: result.value.asksName,
                speaksAsParent: result.value.speaksAsParent,
                questionBeforeList: result.value.questionBeforeList,
                connectorsOffered: result.value.connectorsOffered,
              },
            )
          : null;
        misses = threadV2Misses(fixture, result.value, { judged: judgedAgain });
        misses.push(...contradict(result.value));
      }
    }
    // Production asks once for shorter bubbles when the draft is sendable and
    // still past about 80, then sends the rewrite, split if it is still long.
    if (
      !lengthAsked &&
      !result.refused &&
      result.value &&
      !misses.some((miss) => miss.startsWith('reply:unsendable')) &&
      replyOver80(result.value)
    ) {
      result = await draw(
        `${tag}:length-retry`,
        {
          ...input,
          retry: {
            draft: String(result.value.reply ?? ''),
            problem: voice.retryProblem('topic', 'bubble_length', input),
          },
        },
        true,
      );
      if (!result.refused && result.value) {
        const packed = voice.settleLitWalkReply(String(result.value.reply ?? ''));
        const judgedLength = fixture.sendable
          ? voice.judgeFriendReply(
              packed.text,
              { ...input, step: fixture.judgedAs ?? input.step },
              {
                linkFollows: fixture.linkFollows === true,
                linkAbove: fixture.linkAbove === true,
                ahaMention: result.value.ahaMention ?? null,
                yesToLink: result.value.connectGoogle === true && input.step === 'google',
                parentAsked: result.value.parentQuestion === true,
                lengthSettled: packed.settled,
                offered: result.value.connectorsOffered,
                asksCount: result.value.asksCount,
                asksName: result.value.asksName,
                speaksAsParent: result.value.speaksAsParent,
                questionBeforeList: result.value.questionBeforeList,
                connectorsOffered: result.value.connectorsOffered,
              },
            )
          : null;
        misses = threadV2Misses(fixture, result.value, { judged: judgedLength });
        misses.push(...contradict(result.value));
      }
    }
    if (result.refused || !result.value) {
      failed += 1;
      console.info(`FAIL  ${fixture.id.padEnd(28)} refused:${result.refused ?? 'none'}`);
      continue;
    }
    const sent = voice.settleLitWalkReply(String(result.value?.reply ?? ''));
    for (const bubble of sent.text.split(/\n\n+/)) {
      const trimmed = bubble.trim();
      if (trimmed.length > 80 && trimmed.includes(' ')) misses.push('bubble:over');
    }
    if (misses.length > 0) failed += 1;
    console.info(
      `${(misses.length === 0 ? 'PASS' : 'FAIL').padEnd(5)} ${fixture.id.padEnd(28)} ${misses.join(' ')}`,
    );
    console.info(`      reply: ${JSON.stringify(sent.text)}`);
  }

  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost this run: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (process.env.HALE_SPEND_LEDGER) {
    const ledger = readLedger();
    console.info(
      `ledger spent $${ledger.spentUsd.toFixed(4)} | calls ${ledger.calls} | cap $${HARD_CAP_USD}`,
    );
  }
  if (isDryRun()) {
    console.info(dryReportLine('thread-onboarding-v2'));
    process.exit(0);
  }
  console.info(`overall: ${failed === 0 ? 'PASS (exit 0)' : 'FAIL (exit 1)'}`);
  process.exit(failed === 0 ? 0 : 1);
}

if (process.argv.includes('--estimate')) {
  await estimate();
} else {
  await record().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
