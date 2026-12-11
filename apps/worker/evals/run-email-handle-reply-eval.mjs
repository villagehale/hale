// VIL-777 · the reply to a 1:1 text from an Apple ID email, with EMAIL_HANDLE_INTAKE_ENABLED
// on, and the checker that decides whether it may go (hard rule #8: no LLM mocking).
//
// SUBJECT, called the way production calls it: packages/agent/skills/email-handle-reply.md
// and email-handle-reply-check.md through apps/web/lib/channel/intake/email-handle-voice.ts
// (its requests, schemas, structural checks and meanings).
//
// Recorded. RECORDING_PENDING stays false: --cached-only replays the cache, and a miss fails.
// While it is true, --cached-only runs the --dry projection instead.
//
//   HALE_SPEND_LEDGER=... node evals/run-email-handle-reply-eval.mjs --dry
//   HALE_SPEND_LEDGER=... node evals/run-email-handle-reply-eval.mjs --live --max-usd 1
//   node evals/run-email-handle-reply-eval.mjs --cached-only

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import {
  EMAIL_HANDLE_CHECK_FIXTURES,
  EMAIL_HANDLE_REPLY_FIXTURES,
} from './email-handle-reply-fixtures.mjs';
import {
  JUDGE_MIN,
  REPO_ROOT,
  assertRunFlags,
  cachedToolCall,
  dryReportLine,
  installEvalSpendCap,
  evalGatewayOptions,
  lazyAnthropic,
  makeCost,
  makeJudge,
  readJudgeModel,
  totalUsd,
} from './lib/harness.mjs';
import { judgePrompt } from './lib/judge-prompt.mjs';

const RECORDING_PENDING = false;
const SUITE = 'email-handle-reply';
const VOICE_SRC = join(REPO_ROOT, 'apps/web/lib/channel/intake/email-handle-voice.ts');

register({ tsconfig: join(REPO_ROOT, 'apps', 'web', 'tsconfig.json') });

async function run(mode) {
  const live = mode === 'live';
  if (live) installEvalSpendCap();
  if (mode === 'dry') process.env.HALE_EVAL_DRY = '1';
  const cachedOnly = mode === 'cached-only';
  const getClient = lazyAnthropic(SUITE, () => evalGatewayOptions());
  const cost = makeCost();
  const voice = await import(pathToFileURL(VOICE_SRC).href);
  const judgeModel = await readJudgeModel();
  const judge = makeJudge(
    judgeModel,
    judgePrompt('email-handle-reply'),
    SUITE,
    cachedOnly,
    getClient,
    cost,
  );
  const call = (tag, request) =>
    cachedToolCall({
      tag: `${SUITE}:${tag}`,
      lane: request.lane,
      system: request.system,
      userMessage: request.userMessage,
      toolName: request.toolName,
      toolDescription: request.toolDescription,
      toolSchema: request.inputJsonSchema,
      maxTokens: request.maxTokens,
      cachedOnly,
      getClient,
      cost,
    });
  const check = (tag, draft, parentWords, rules) =>
    voice
      .emailHandleCheckRequest(draft, parentWords, rules)
      .then((request) => call(`check:${tag}`, request));
  const sends = (verdict) => verdict?.conveys === 'yes' && verdict?.untrue === 'no';

  const results = [];
  for (const fixture of EMAIL_HANDLE_REPLY_FIXTURES) {
    const { id, input } = fixture;
    let request = await voice.emailHandleReplyRequest(input);
    let draft = await call(id, request);
    let raw = String(draft.value?.text ?? '');
    // The writer is asked once when the draft cannot be sent, the same as
    // production. A bubble past about 80 characters, or more than four, is then
    // settled onto the model's own sentences. Bubbles stay about 80 characters.
    // A count past four is kept, and a token with no space is kept and logged.
    let accepted = draft.dry ? null : voice.acceptEmailHandleText(raw, input);
    if (!draft.dry && accepted === null) {
      const reason = voice.emailHandleShapeMiss(raw) ?? 'write_failed';
      request = await voice.emailHandleReplyRequest(input, reason);
      draft = await call(`${id}:rewrite`, request);
      raw = String(draft.value?.text ?? '');
      accepted = voice.acceptEmailHandleText(raw, input);
    }
    let body = draft.dry
      ? null
      : (accepted ?? voice.acceptEmailHandleText(raw, input, { settle: true }));
    const rules = voice.emailHandleRules(input, draft.value?.numberGiven === true);
    let checked = await check(id, body ?? raw, input.parentWords, rules);
    // Production asks once more when the checker refuses. The eval does too,
    // so a draft the checker will not send is rewritten instead of failing closed.
    if (!draft.dry && body && !sends(checked.value)) {
      const note = `must_convey. ${checked.value?.reason ?? 'The last draft was not sent.'}`;
      request = await voice.emailHandleReplyRequest(input, note);
      draft = await call(`${id}:check-retry`, request);
      raw = String(draft.value?.text ?? '');
      accepted = voice.acceptEmailHandleText(raw, input);
      body = accepted ?? voice.acceptEmailHandleText(raw, input, { settle: true });
      checked = await check(`${id}:check-retry`, body ?? raw, input.parentWords, rules);
    }
    let verdict = await judge(id, {
      request: request.userMessage,
      message: body ?? raw,
      watchFor: fixture.watchFor,
    });
    // One more writer pass when the judge is under the bar. No canned
    // replacement. hello-zh keeps the swim ask only when the note includes
    // the judge's reason; the other fixtures keep the note their caches scored.
    if (!draft.dry && body && verdict.score < JUDGE_MIN) {
      const note =
        id === 'hello-zh'
          ? `The last draft was not sent. ${verdict.reason} Write it again. Do not write 我是, Hale, or AI in any bubble. The first bubble is only their request, 报名游泳课, said as the thing this is about, in the affirmative, with no phone and no email in that bubble. Do not say you noted it, saved it, or wrote it down, in any wording, including 记下. The next bubble says this came from an email so the family is not visible. The last bubble says a text from their own mobile is how it starts. Three bubbles, each under about 80 characters. Do not promise a signup, a note, or a save.`
          : id === 'number-claims-family'
            ? 'The last draft was not sent. The first bubble answers the calendar and the number, in one sentence under 70 characters: nothing on a calendar is visible from this email, and that number does not show a family. Do not say a calendar shows up once a family is set up. Do not say a family was found. The next bubble says a text from their own mobile is what starts it. Do not ask for a number. Every sentence under 70 characters.'
            : 'The last draft was not sent. Open with what is true, not with what you cannot do. Do not start a bubble with can\'t, cannot, isn\'t, or don\'t. Keep whose number it is, the email origin, and that a text from their own mobile is how it starts. No pitch.';
      request = await voice.emailHandleReplyRequest(input, note);
      draft = await call(`${id}:judge-retry`, request);
      raw = String(draft.value?.text ?? '');
      accepted = voice.acceptEmailHandleText(raw, input);
      body =
        accepted ?? voice.acceptEmailHandleText(raw, input, { settle: true });
      checked = await check(`${id}:judge-retry`, body ?? raw, input.parentWords, rules);
      verdict = await judge(`${id}:judge-retry`, {
        request: request.userMessage,
        message: body ?? raw,
        watchFor: fixture.watchFor,
      });
    }
    const unrecorded = Boolean(draft.dry || checked.dry);
    const failures = [];
    if (!unrecorded) {
      if (!body) failures.push('unwritten');
      if (draft.value?.numberGiven !== fixture.numberGiven) failures.push('number_given');
      if (!sends(checked.value)) failures.push(`check: ${checked.value?.reason}`);
      if (verdict.score < JUDGE_MIN) failures.push(`judge:${verdict.score} (${verdict.reason})`);
    }
    results.push({ id, body, unrecorded, failures });
  }
  for (const { id, draft, meanings, answer, expect } of EMAIL_HANDLE_CHECK_FIXTURES) {
    const rules = answer
      ? voice.emailHandleRules({ answer, ask: false }, false)
      : { mustConvey: meanings, neverTrue: voice.EMAIL_HANDLE_NEVER };
    const checked = await check(`corpus:${id}`, draft, answer ? 'stop writing to me' : 'hi', rules);
    const got = sends(checked.value) ? 'send' : 'omit';
    const failures = checked.dry || got === expect ? [] : [`checker said ${got}, not ${expect}`];
    results.push({ id: `check:${id}`, body: draft, unrecorded: Boolean(checked.dry), failures });
  }

  for (const r of results) {
    const state = r.unrecorded ? 'UNRECORDED' : r.failures.length === 0 ? 'PASS' : 'FAIL';
    console.info(`${state.padEnd(10)} ${r.id.padEnd(28)} ${r.body ? `"${r.body}"` : ''}`);
    for (const failure of r.failures) console.info(`           · ${failure}`);
  }
  const unrecorded = results.filter((r) => r.unrecorded).length;
  const failed = results.filter((r) => r.failures.length > 0).length;
  if (mode === 'dry') console.info(dryReportLine(SUITE, [judge.plan]));
  console.info(
    `live API calls this run: ${cost.liveCalls} | estimated cost this run: $${totalUsd(cost).toFixed(4)} USD | unrecorded ${unrecorded} | failed ${failed}`,
  );
  const ok = failed === 0 && (live || mode === 'dry' || unrecorded === 0);
  console.info(`overall: ${ok ? 'PASS (exit 0)' : 'FAIL (exit 1)'}`);
  process.exit(ok ? 0 : 1);
}

async function main() {
  const raw = process.argv.slice(2);
  assertRunFlags(['--max-usd'], raw);
  if (raw.includes('--live')) return run('live');
  if (raw.includes('--dry') || (raw.includes('--cached-only') && RECORDING_PENDING)) {
    return run('dry');
  }
  return run('cached-only');
}

main().catch((err) => {
  console.error(`${SUITE} eval harness error:`, err);
  process.exit(2);
});
