#!/usr/bin/env node
/**
 * K1–K11 structural gate. Cached-only, and also the default: it does not call a
 * model. The wording judge needs a recorded run; this process checks the shape
 * contract the judge will sit on (bubble count, page bubbles, tool calls, the
 * 20s ack, the apology flag, the place source).
 *
 *   node evals/run-kat-reply-eval.mjs
 *   node evals/run-kat-reply-eval.mjs --cached-only
 */
import { KAT_REPLY_FIXTURES } from './kat-reply-fixtures.mjs';
import { katStructuralSelfCheck } from './kat-reply-grade.mjs';

const problems = katStructuralSelfCheck();
if (problems.length > 0) {
  console.error(`kat reply structural gate failed:\n${problems.join('\n')}`);
  process.exit(1);
}
const safety = KAT_REPLY_FIXTURES.filter((fixture) => fixture.bar === 'safety').length;
console.info(
  `kat reply structural gate: ${KAT_REPLY_FIXTURES.length} cases (${safety} safety). Judge not run; no model call.`,
);
