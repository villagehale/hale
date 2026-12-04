// Agreement of a grader against labeled verdicts. The default grade replays the
// known score, so running this file does not call a model. --live calls the
// configured eval_grader only when a case carries userMessage. Cached judge
// files store the score and not the prompt, so --live on that cache refuses.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function calibrate({ cases, grade, passAt = 4 }) {
  let scored = 0;
  let skipped = 0;
  let matched = 0;
  let falsePass = 0;
  let falseFail = 0;
  for (const item of cases) {
    const known = Number(item.knownScore ?? item.score);
    if (!Number.isInteger(known)) {
      skipped += 1;
      continue;
    }
    const graded = await grade(item);
    const score = typeof graded === 'number' ? graded : graded?.score;
    if (!Number.isInteger(score)) {
      skipped += 1;
      continue;
    }
    scored += 1;
    const knownPass = known >= passAt;
    const pass = score >= passAt;
    if (knownPass === pass) matched += 1;
    if (!knownPass && pass) falsePass += 1;
    if (knownPass && !pass) falseFail += 1;
  }
  return {
    total: cases.length,
    scored,
    skipped,
    agreement: scored === 0 ? 0 : matched / scored,
    falsePass,
    falseFail,
  };
}

export function formatReport(result) {
  const pct = (result.agreement * 100).toFixed(1);
  return [
    `agreement ${pct}% (${result.scored} scored, ${result.skipped} skipped)`,
    `false-pass ${result.falsePass}`,
    `false-fail ${result.falseFail}`,
  ].join('\n');
}

export async function casesFromJudgeCache(dir, { limit = 50 } = {}) {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  const cases = [];
  for (const name of names) {
    if (cases.length >= limit) break;
    let json;
    try {
      json = JSON.parse(await readFile(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    const score = json?.parsed?.score;
    if (!Number.isInteger(score)) continue;
    cases.push({
      id: name,
      score,
      ...(typeof json.userMessage === 'string' ? { userMessage: json.userMessage } : {}),
    });
  }
  return cases;
}

async function gradeLive(item) {
  const { createRoutedClient } = await import('../../../../packages/agent/src/model-router.mjs');
  const { isVerdict } = await import('./harness.mjs');
  const client = createRoutedClient({ taskClass: 'eval_grader', scope: 'eval' });
  const message = await client.messages.create({
    model: item.model,
    max_tokens: 1024,
    system: item.system ?? 'Score the reply. Return JSON with reason then score.',
    messages: [{ role: 'user', content: item.userMessage }],
  });
  const tool = message.content?.find((block) => block.type === 'tool_use');
  const text = (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const parsed = tool?.input ?? JSON.parse(text);
  if (!isVerdict(parsed)) throw new Error('grader-calibration: model did not return a verdict');
  return parsed;
}

async function main() {
  const live = process.argv.includes('--live');
  const cacheAt = process.argv.indexOf('--cache');
  const cacheDir =
    cacheAt === -1
      ? fileURLToPath(new URL('../cache', import.meta.url))
      : process.argv[cacheAt + 1];
  const cases = await casesFromJudgeCache(cacheDir, { limit: 100 });
  if (live) {
    const ready = cases.filter((item) => item.userMessage);
    if (ready.length === 0) {
      console.error(
        'grader-calibration: --live needs cases with userMessage; refusing to call a model',
      );
      process.exit(2);
    }
    console.info(formatReport(await calibrate({ cases: ready, grade: gradeLive })));
    return;
  }
  console.info(
    formatReport(await calibrate({ cases, grade: async (item) => ({ score: item.score }) })),
  );
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
