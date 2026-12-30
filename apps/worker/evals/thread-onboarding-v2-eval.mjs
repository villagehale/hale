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
// it rides). The suite arms the intake append flag the same way and sends the live
// append request, including earlier contents on a later turn. The subject is the
// production parent reply: Gemini, gemini-4-neon, built the same way as the kat-reply
// eval. The cache key keeps the lane id, so recording on neon does not move a key.
// The cache is committed, and CI replays this suite cached-only.
//
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --estimate
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --dry
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true HALE_SPEND_LEDGER=... node --env-file=... \
//     evals/thread-onboarding-v2-eval.mjs --live --max-usd <cap>
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --cached-only --append-on
//   THREAD_ONBOARDING_V2_ENABLED=true COLD_START_LADDER_ENABLED=true node evals/thread-onboarding-v2-eval.mjs --cached-only --append-off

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
  installEvalSpendCap,
  isDryRun,
  makeCost,
  totalUsd,
} from './lib/harness.mjs';
import {
  THREAD_V2_FIXTURES,
  promiseOnlyFindReply,
  threadV2Misses,
} from './thread-onboarding-v2-fixtures.mjs';
import {
  SHARED_RECORDING_CAP_USD,
  appendCallFields,
  armIntakeAppendEval,
  countingCacheMisses,
  rememberAppend,
  withAppendMode,
  withAppendPrior,
} from './lib/intake-append-eval.mjs';
import { PARENT_REPLY_MODEL, parentReplyGeminiClient } from './lib/parent-reply-gemini.mjs';

// Parent replies stay on Gemini, the Prod reply model. Carbon is the kat-reply
// pin for every other call; this suite only composes the parent reply.
const HARD_CAP_USD = SHARED_RECORDING_CAP_USD;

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
const FIND_REPLACE_SRC = join(
  REPO_ROOT,
  'apps',
  'web',
  'lib',
  'channel',
  'intake',
  'find-replace.ts',
);
const WINDOW_SRC = join(
  REPO_ROOT,
  'apps',
  'web',
  'lib',
  'channel',
  'activity',
  'catalog-keyword.ts',
);
const CATALOG_SRC = join(REPO_ROOT, 'packages', 'flags', 'src', 'catalog.ts');
const APPEND_SRC = join(REPO_ROOT, 'apps', 'web', 'lib', 'channel', 'intake', 'intake-append-prompt.ts');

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
  const appendMode = await armIntakeAppendEval(importTs, CATALOG_SRC);
  const agent = await importTs(AGENT_SRC);
  const voice = await importTs(VOICE_SRC);
  const append = await importTs(APPEND_SRC);
  const findReplace = await importTs(FIND_REPLACE_SRC);
  const catalog = await importTs(WINDOW_SRC);
  const skill = await agent.loadSkill(SKILL_PATH);
  const lane = agent.pickLane(skill.meta.task);
  return { agent, voice, append, findReplace, catalog, lane, appendMode };
}

async function estimate() {
  const { voice } = await loadSubject();
  const price = PRICE[PARENT_REPLY_MODEL];
  if (!price) throw new Error(`no list price for ${PARENT_REPLY_MODEL}`);
  let usd = 0;
  for (const fixture of THREAD_V2_FIXTURES) {
    const draws = fixture.draws ?? 1;
    const input = inputFor(fixture);
    const tokens =
      estimateTokens((await voice.friendVoiceSystem(input, fixture.prompt === 'short')).system) +
      estimateTokens(voice.intakeComposerAppend(input).userMessage) +
      estimateTokens(
        fixture.liveFindSchema
          ? await voice.friendReplySchemaForTurn(input)
          : voice.onboardingReplyToolSchema(input),
      );
    // Worst case: the draw, a markup retry, then claim, health, shape, and length rewrites.
    usd +=
      draws *
      6 *
      ((tokens / 1e6) * price.input + (voice.onboardingReplyMaxTokens() / 1e6) * price.output);
  }
  console.info(
    `thread-onboarding-v2: estimate to record ${THREAD_V2_FIXTURES.length} fixtures on ${PARENT_REPLY_MODEL}, priced at max_tokens with retries. live API calls: 0. nothing written. $${usd.toFixed(4)} USD. Cap is the caller's --max-usd.`,
  );
}

async function record() {
  assertRunFlags(['--env-file', '--max-usd']);
  if (process.argv.includes('--live')) {
    const cap = readCapUsd();
    if (cap === null || !(cap > 0) || cap > HARD_CAP_USD) {
      console.error(
        `thread-onboarding-v2: --live needs a caller-set --max-usd at most ${HARD_CAP_USD}. nothing run.`,
      );
      process.exit(2);
    }
    if (!process.env.HALE_SPEND_LEDGER) {
      console.error('thread-onboarding-v2: set HALE_SPEND_LEDGER. nothing run.');
      process.exit(2);
    }
  }
  installEvalSpendCap();
  const cost = makeCost();
  const cachedOnly = process.argv.includes('--cached-only');
  const { agent, voice, append, findReplace, catalog, lane, appendMode } = await loadSubject();
  const getClient = parentReplyGeminiClient(agent, 'thread-onboarding-v2');
  const countMisses = countingCacheMisses();
  const appendLogs = new Map();
  console.info(`append: ${appendMode}`);

  let failed = 0;
  let missing = 0;
  let passed = 0;
  let graded = 0;
  let promiseOnly = 0;
  const katStyle = [];
  const judgeOpts = (fixture, input, value, lengthSettled) => ({
    linkFollows: fixture.linkFollows === true,
    linkAbove: fixture.linkAbove === true,
    ahaMention: value?.ahaMention ?? null,
    yesToLink: value?.connectGoogle === true && input.step === 'google',
    parentAsked: value?.parentQuestion === true,
    ...(value?.questionAnswer !== undefined ? { questionAnswer: value.questionAnswer } : {}),
    lengthSettled,
    offered: value?.connectorsOffered,
    asksCount: value?.asksCount,
    asksName: value?.asksName,
    speaksAsParent: value?.speaksAsParent,
    questionBeforeList: value?.questionBeforeList,
    connectorsOffered: value?.connectorsOffered,
    scheduleRecorded: Array.isArray(value?.scheduleAdds) && value.scheduleAdds.length > 0,
    ...(value?.asksHalePrice !== undefined ? { asksHalePrice: value.asksHalePrice } : {}),
    ...(value?.deniesOpeningDate !== undefined
      ? { deniesOpeningDate: value.deniesOpeningDate }
      : {}),
    ...(value?.saysNothing !== undefined ? { saysNothing: value.saysNothing } : {}),
    findAsk: value?.findAsk ?? null,
    findExclude: value?.findExclude ?? [],
  });
  for (const fixture of THREAD_V2_FIXTURES) {
    const drawCount = fixture.draws ?? 1;
    for (let drawN = 1; drawN <= drawCount; drawN += 1) {
      let input = inputFor(fixture);
      if (fixture.appendAfter && appendMode === 'on') {
        const prior = appendLogs.get(fixture.appendAfter);
        if (!prior) {
          missing += 1;
          console.info(`MISS  ${fixture.id.padEnd(28)} append-after:${fixture.appendAfter}`);
          continue;
        }
        input = withAppendPrior(append, input, prior);
      } else {
        input = withAppendMode(voice, append, input, appendMode);
      }
      const tagId = drawCount > 1 ? `${fixture.id}:draw-${drawN}` : fixture.id;
      const tag = `thread-onboarding-v2:${tagId}`;
      const draw = async (drawTag, drawInput = input, short = fixture.prompt === 'short') => {
        const toolSchema = fixture.liveFindSchema
          ? await voice.friendReplySchemaForTurn(drawInput)
          : voice.onboardingReplyToolSchema(drawInput);
        if (fixture.liveFindSchema) {
          for (const field of ['findDay', 'findTimeOfDay', 'findMaxPrice']) {
            if (!(field in (toolSchema.properties ?? {}))) {
              throw new Error(`thread-onboarding-v2: live schema missing ${field}`);
            }
          }
        }
        const fields = appendCallFields(voice, drawInput);
        const drawn = await cachedToolCall({
          tag: drawTag,
          lane,
          system: (await voice.friendVoiceSystem(drawInput, short)).system,
          userMessage: fields.userMessage,
          ...(fields.priorMessages ? { priorMessages: fields.priorMessages } : {}),
          toolName: voice.ONBOARDING_REPLY_TOOL,
          toolDescription: voice.ONBOARDING_REPLY_TOOL_DESCRIPTION,
          toolSchema,
          maxTokens: voice.onboardingReplyMaxTokens(),
          cachedOnly,
          allowMiss: countMisses,
          getClient,
          cost,
        }).catch((err) => {
          // A draw production refuses (call markup in a field) is that refusal, named.
          // Markup is asked once more, the same request, under its own cache tag.
          // It is not stripped: stripping would keep the answer and drop the field.
          if (err?.name !== 'StructuredOutputError') throw err;
          return { refused: err.outcome, value: null };
        });
        return { ...drawn, append: fields.append };
      };
      let result = await draw(tag);
      if (result.miss) {
        missing += 1;
        console.info(`MISS  ${tagId.padEnd(28)} cache`);
        continue;
      }
      if (result.refused === 'tool_markup') result = await draw(`${tag}:markup-retry`);
      // Production holds the first speak when the find's second speak will
      // replace it. Grade that draft the same way: keep the capture, skip
      // prose retries and the sendable judge. A first speak with no second
      // fixture is a miss, not an empty pass.
      const searchAlreadyRan = input.search?.ran === true;
      const findLines = input.findLines ?? [];
      const inputStartsFind = Boolean(
        input.findAsk ||
          (input.findKeywords?.length ?? 0) > 0 ||
          catalog.acceptCatalogWindow(input.findWindow) ||
          input.findDay ||
          input.findTimeOfDay ||
          input.findMaxPrice != null,
      );
      // A fixture that omits find lines is not an unnamed first search. The
      // cold walk already has the map by then. A pre-search ask names the find
      // on the turn itself, the way price-miss-ask does.
      const storedFind = findLines.length > 0 || searchAlreadyRan || !inputStartsFind;
      const retryStoredFind = !storedFind && inputStartsFind;
      const heldFirstSpeak =
        !searchAlreadyRan &&
        !result.dry &&
        !result.refused &&
        result.value &&
        findReplace.findReplacesFirstSpeak({
          capture: {
            stopAsking: result.value.stopAsking === true,
            connectGoogle: result.value.connectGoogle === true,
            findAsk: result.value.findAsk ?? null,
            findKeywords: result.value.findKeywords ?? [],
            findWindow: result.value.findWindow ?? null,
            findArea: result.value.findArea ?? null,
            findExclude: result.value.findExclude ?? [],
            findPreferCheap: result.value.findPreferCheap === true,
            findShortCommitment: result.value.findShortCommitment === true,
            findPreferTransit: result.value.findPreferTransit === true,
            findTimeOfDay: result.value.findTimeOfDay ?? null,
            findDay: result.value.findDay ?? null,
            findMaxPrice: result.value.findMaxPrice ?? null,
            findAvoidMidday: result.value.findAvoidMidday === true,
            findTooFar: result.value.findTooFar === true,
          },
          activityOffer: false,
          retryStoredFind,
          findTown: input.placeLabel ?? null,
          findAges: input.ageMonths ?? [],
          storedFind,
        });
      const secondSpeak = THREAD_V2_FIXTURES.find(
        (row) => row.appendAfter === fixture.id && row.over?.search?.ran === true,
      );
      if (heldFirstSpeak && !secondSpeak) {
        failed += 1;
        console.info(`FAIL  ${tagId.padEnd(28)} second-speak:missing`);
        continue;
      }
      // Production refuses a save nothing was stored for, and asks once. The
      // rewrite is what would be sent.
      const adds = Array.isArray(result.value?.scheduleAdds) ? result.value.scheduleAdds.length : 0;
      const balletFold = String(result.value?.reply ?? '').toLowerCase();
      const balletOff =
        fixture.id === 'reminder-ballet' &&
        BALLET_OFF_WORDS.some((words) => balletFold.includes(words));
      let lengthAsked = false;
      if (
        !heldFirstSpeak &&
        !result.dry &&
        !result.refused &&
        ((result.value?.claimsSaved === true && adds === 0) || balletOff)
      ) {
        const problem = voice.retryProblem(
          balletOff ? 'schedule' : 'unbacked_save',
          undefined,
          input,
        );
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
        fixture.offersBoth === true &&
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
      if (!heldFirstSpeak && !result.dry && !result.refused && echoed.length > 0) {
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
        console.info(`DRY   ${tagId}`);
        continue;
      }
      if (result.refused) {
        failed += 1;
        console.info(`FAIL  ${tagId.padEnd(28)} refused:${result.refused}`);
        continue;
      }
      // The production judge, on the text the sender would actually send. A bubble
      // past about 80 characters is split at the model's own sentences first.
      const settled = voice.settleLitWalkReply(String(result.value?.reply ?? ''));
      const judged = heldFirstSpeak
        ? { ok: true }
        : fixture.sendable
          ? voice.judgeFriendReply(
              settled.text,
              { ...input, step: fixture.judgedAs ?? input.step },
              judgeOpts(fixture, input, result.value, settled.settled),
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
      const answerMiss = misses.some(
        (miss) =>
          miss.startsWith('questionAnswer:') ||
          miss.startsWith('answer:') ||
          miss.startsWith('offer:'),
      );
      const shape =
        misses.length > 0 &&
        (fixture.id === 'google-yes' ||
          answerMiss ||
          (misses.includes('asks:false') && fixture.expect?.asks === true) ||
          misses.some((miss) => miss.startsWith('reply:unsendable:question')) ||
          misses.some((miss) => miss.startsWith('reply:unsendable:invented')));
      if (!heldFirstSpeak && !result.dry && shape) {
        const judgeInput = { ...input, step: fixture.judgedAs ?? input.step };
        const answerDetail =
          judged && judged.ok === false && String(judged.detail ?? '').startsWith('answer')
            ? judged.detail
            : 'answer_missing';
        const problem =
          fixture.id === 'google-yes'
            ? voice.retryProblem('question', 'asks_nothing', input)
            : answerMiss
              ? voice.retryProblem('question', answerDetail, input)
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
                judgeOpts(fixture, input, result.value, again.settled),
              )
            : null;
          misses = threadV2Misses(fixture, result.value, { judged: judgedAgain });
          misses.push(...contradict(result.value));
        }
      }
      // Production asks once for shorter bubbles when the draft is sendable and
      // still past about 80, then sends the rewrite, split if it is still long.
      if (
        !heldFirstSpeak &&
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
                judgeOpts(fixture, input, result.value, packed.settled),
              )
            : null;
          misses = threadV2Misses(fixture, result.value, { judged: judgedLength });
          misses.push(...contradict(result.value));
        }
      }
      if (result.miss) {
        missing += 1;
        console.info(`MISS  ${tagId.padEnd(28)} cache`);
        continue;
      }
      if (result.refused || !result.value) {
        failed += 1;
        console.info(`FAIL  ${tagId.padEnd(28)} refused:${result.refused ?? 'none'}`);
        continue;
      }
      const sent = voice.settleLitWalkReply(String(result.value?.reply ?? ''));
      if (result.append) {
        appendLogs.set(fixture.id, rememberAppend(append, result.append, sent.text));
      }
      if (promiseOnlyFindReply(input.findLines, sent.text, result.value?.findExclude)) {
        promiseOnly += 1;
      }
      if (!heldFirstSpeak) {
        for (const bubble of sent.text.split(/\n\n+/)) {
          const trimmed = bubble.trim();
          if (trimmed.length > 80 && trimmed.includes(' ')) misses.push('bubble:over');
        }
      }
      graded += 1;
      if (misses.length > 0) failed += 1;
      else passed += 1;
      if (fixture.id === 'kat-find-opener' || fixture.id === 'kat-find-opener-next') {
        katStyle.push(`${tagId}:${misses.length === 0 ? 'PASS' : 'FAIL'}`);
      }
      console.info(
        `${(misses.length === 0 ? 'PASS' : 'FAIL').padEnd(5)} ${tagId.padEnd(28)} ${misses.join(' ')}`,
      );
      console.info(`      reply: ${JSON.stringify(sent.text)}`);
    }
  }

  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost this run: $${totalUsd(cost).toFixed(4)} USD`,
  );
  if (process.env.HALE_SPEND_LEDGER) {
    const ledger = readLedger();
    console.info(
      `ledger spent $${ledger.spentUsd.toFixed(4)} | calls ${ledger.calls} | cap $${readCapUsd() ?? 'unset'}`,
    );
  }
  if (isDryRun()) {
    console.info(dryReportLine('thread-onboarding-v2'));
    process.exit(0);
  }
  console.info(`append: ${appendMode}`);
  console.info(`pass rate: ${passed}/${graded}`);
  console.info(`kat-style: ${katStyle.join(' ') || 'none'}`);
  console.info(`promise-only: ${promiseOnly}`);
  if (countMisses) console.info(`missing keys: ${missing}`);
  const ok = failed === 0 && missing === 0;
  console.info(`overall: ${ok ? 'PASS (exit 0)' : 'FAIL (exit 1)'}`);
  process.exit(ok ? 0 : 1);
}

if (process.argv.includes('--estimate')) {
  await estimate();
} else {
  await record().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
