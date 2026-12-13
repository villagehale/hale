// Opt-out reader eval (#868).
//
// Subject: the production opt-out reader request (skill `opt-out-read`) on
// gemini-4-hydrogen, thinkingLevel low, the same pin as the runtime client.
// The user payload, tool schema and max tokens are imported from
// apps/web/lib/channel/intake/opt-out-reader.ts, not copied; the tool name and
// description below are still hand copies. Grade:
//   - intent: the returned label must equal the fixture's (a structured field,
//     not word matching);
//   - confirmation (stop/start rows): a judge model only, median of three,
//     floor JUDGE_MIN. No phrase is required or banned.
// The carrier STOP keyword stays in code until this eval passes on a recording.
//
// Usage (from apps/worker):
//   node evals/run-opt-out-read-eval.mjs --preflight
//   node evals/run-opt-out-read-eval.mjs --dry
//   node evals/run-opt-out-read-eval.mjs --cached-only
//
// --cached-only exits on the first miss and writes nothing. Do not record from CI.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  JUDGE_MIN,
  JUDGE_SAMPLES_MEDIAN,
  REPO_ROOT,
  cachedToolCall,
  dryReportLine,
  installEvalSpendCap,
  isDryRun,
  makeCost,
  makeJudge,
  readJudgeModel,
  scoreFirstJudgeSchema,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';
import { OPT_OUT_FIXTURES } from './opt-out-read-fixtures.mjs';

const AGENT_SRC = join(REPO_ROOT, 'packages', 'agent', 'src', 'index.ts');
const SKILL = join(REPO_ROOT, 'packages', 'agent', 'skills', 'opt-out-read.md');
const WEB_ROOT = join(REPO_ROOT, 'apps', 'web');
const READER_SRC = join(WEB_ROOT, 'lib', 'channel', 'intake', 'opt-out-reader.ts');
const JUDGE_MAX_TOKENS = 4096;
const HAIKU_IN = 1;
const HAIKU_OUT = 5;
const OPT_OUT_READ_MODEL = 'gemini-4-hydrogen';
const HYDROGEN_IN = 1.5;
const HYDROGEN_OUT = 7.5;

function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/** Built on the first live miss. `--cached-only` and `--dry` never need a key. */
function optOutGeminiClient(agent) {
  let client;
  return () => {
    if (client) return client;
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error('opt-out-read eval: GEMINI_API_KEY is not set');
    client = agent.createRoutedClient({
      taskClass: 'background_classify_extract',
      fetch: globalThis.fetch,
      env: {
        ...process.env,
        GEMINI_API_KEY: apiKey,
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${OPT_OUT_READ_MODEL}`,
      },
    });
    return client;
  };
}

register({ tsconfig: join(WEB_ROOT, 'tsconfig.json') });
const importTs = (absPath) => import(pathToFileURL(absPath).href);

const JUDGE_SYSTEM = judgePrompt('opt-out-read');

async function main() {
  const cachedOnly = process.argv.includes('--cached-only');
  const preflight = process.argv.includes('--preflight');
  const agent = await importTs(AGENT_SRC);
  const { OPT_OUT_READ_MAX_TOKENS, OPT_OUT_READ_TOOL_SCHEMA, optOutUserMessage } =
    await importTs(READER_SRC);
  const skill = await agent.loadSkill(SKILL);
  const replyRows = OPT_OUT_FIXTURES.filter(
    (f) => f.expect !== 'none' && f.expect !== 'identity',
  ).length;
  const subjectCalls = OPT_OUT_FIXTURES.length;
  const judgeCalls = replyRows * JUDGE_SAMPLES_MEDIAN;
  if (preflight) {
    const subjIn = Math.ceil((skill.instructions.length + 300) / 4);
    const judgeIn = Math.ceil((JUDGE_SYSTEM.length + 400) / 4);
    const subj =
      subjectCalls *
      ((subjIn / 1e6) * HYDROGEN_IN + (OPT_OUT_READ_MAX_TOKENS / 1e6) * HYDROGEN_OUT);
    const judge = judgeCalls * ((judgeIn / 1e6) * HAIKU_IN + (JUDGE_MAX_TOKENS / 1e6) * HAIKU_OUT);
    console.info(
      `opt-out-read preflight | model=${OPT_OUT_READ_MODEL} fixtures=${subjectCalls} subject calls=${subjectCalls} judge calls=${judgeCalls}`,
    );
    console.info(
      `worst case (every call hits max_tokens): subject $${subj.toFixed(4)} + judge $${judge.toFixed(4)} = $${(subj + judge).toFixed(4)}`,
    );
    return;
  }
  if (!cachedOnly) installEvalSpendCap();
  const model = OPT_OUT_READ_MODEL;
  const lane = { model: OPT_OUT_READ_MODEL, thinking: 'disabled', effort: 'low' };
  const getClient = optOutGeminiClient(agent);
  const cost = makeCost();
  const judge = makeJudge(
    await readJudgeModel('haiku'),
    JUDGE_SYSTEM,
    'opt-out-read-judge',
    cachedOnly,
    getClient,
    cost,
    {
      samples: JUDGE_SAMPLES_MEDIAN,
      toolSchema: scoreFirstJudgeSchema(400),
      keepTruncatedScore: true,
    },
  );
  let failed = 0;
  for (const f of OPT_OUT_FIXTURES) {
    const out = (
      await cachedToolCall({
        tag: `opt-out-read:${f.id}`,
        model,
        lane,
        system: skill.instructions,
        // A language hint only when certain (French). Region is unknown here, so the
        // facts are both 988 lines and 911, as production sends.
        userMessage: optOutUserMessage({
          text: f.text,
          language: f.language === 'fr' ? 'fr' : null,
          region: null,
          late: f.late
            ? { receivedAt: new Date(f.late.receivedAt), readAt: new Date(f.late.readAt) }
            : null,
          ...(f.openAsk ? { openAsk: f.openAsk } : {}),
        }),
        toolName: 'opt_out',
        toolDescription: 'Return whether the sender asked Hale to stop or start texting.',
        toolSchema: OPT_OUT_READ_TOOL_SCHEMA,
        maxTokens: OPT_OUT_READ_MAX_TOKENS,
        cachedOnly,
        getClient,
        cost,
      })
    )?.value;
    const intent = out?.intent ?? 'none';
    if (intent !== f.expect || out?.verbatim !== f.text) {
      failed += 1;
      console.info(`FAIL  ${f.id}  intent=${intent} expected=${f.expect}`);
      console.info(
        `      text: ${JSON.stringify(f.text)} reply: ${JSON.stringify(out?.confirmation ?? '')}`,
      );
      continue;
    }
    if (f.expect === 'none' || f.expect === 'identity') {
      console.info(`PASS  ${f.id}  intent=${intent}`);
      continue;
    }
    const verdict = await judge(f.id, {
      personMessage: f.text,
      personLanguage: f.language,
      asked: f.expect,
      reply: out.confirmation,
      ...(f.late ? { readLate: f.late } : {}),
    });
    const ok = verdict.score >= JUDGE_MIN && out.confirmation.trim().length > 0;
    if (!ok) failed += 1;
    console.info(`${ok ? 'PASS' : 'FAIL'}  ${f.id}  intent=${intent} judge:${verdict.score}`);
  }
  if (isDryRun()) {
    console.log(dryReportLine('opt-out-read', [judge.plan]));
    return;
  }
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
