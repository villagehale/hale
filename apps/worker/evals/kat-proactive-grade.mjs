// The objective half of the Kat proactive eval (run-kat-proactive-eval.mjs): the shape of
// what the parent's phone shows, and proof the words are the model's. Voice, order and
// grounding are the judge's. Nothing here reads meaning: no word list, no phrase match.

import { bubbleShapeFailures } from './coach-bubbles-grade.mjs';
import { KAT_PROACTIVE_FIXTURES } from './kat-proactive-fixtures.mjs';

const fold = (text) => text.replace(/\s+/g, ' ').trim();

/** Every string a model call answered with, tool input included, folded. */
export function modelStrings(responses) {
  const out = [];
  const walk = (value) => {
    if (typeof value === 'string') out.push(fold(value));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  for (const response of responses) {
    for (const block of response?.content ?? []) {
      if (block.type === 'text') walk(block.text);
      if (block.type === 'tool_use') walk(block.input);
    }
  }
  return out;
}

/**
 * What is wrong with one draw, as named failures. `bubbles` is the lit send's split of the
 * composed text; `written` is what the model answered. A bubble of words that no model
 * answer holds is copy code added: a template, a fixed line, a filled-in blank.
 */
export function katProactiveFailures({ fixture, bubbles, written, composed, texts = [] }) {
  if (!composed) return ['nothing composed: the sender would send nothing'];
  const failures = bubbleShapeFailures(bubbles, { maxBubbles: fixture.maxBubbles });
  const pages = new Set(fixture.pages);
  // A page the text set inside a sentence leaves a hole when it goes out on its own
  // ("Head to to get in"): words after it on its line mean it was not set apart.
  for (const text of texts) {
    for (const page of pages) {
      const at = text.indexOf(page);
      if (at < 0) continue;
      const rest = text.slice(at + page.length).split('\n')[0];
      if (/\p{L}/u.test(rest)) failures.push(`page ${page} sits inside a sentence`);
    }
  }
  for (const page of fixture.mustCarry) {
    if (!bubbles.includes(page)) failures.push(`page ${page} did not arrive as its own bubble`);
  }
  if (written.length === 0) failures.push('no model call: the text is not model-written');
  for (const bubble of bubbles) {
    if (pages.has(bubble)) continue;
    const words = fold(bubble);
    const pieces = words.split(/\s+/);
    // A page code took out of the middle of a sentence leaves the two halves; each half
    // is still the model's.
    const held = written.some((answer) => answer.includes(words));
    const heldInParts =
      !held &&
      written.some((answer) => {
        let from = 0;
        for (const piece of pieces) {
          const at = answer.indexOf(piece.replace(/[.,;:!?。，！？]+$/u, ''), from);
          if (at < 0) return false;
          from = at;
        }
        return true;
      });
    if (!held && !heldInParts) failures.push(`a bubble no model wrote: "${words.slice(0, 80)}"`);
  }
  return [...new Set(failures)];
}

/** The gate checks its own pass and fail shapes without a model. */
export function katProactiveSelfCheck() {
  const problems = [];
  const ids = KAT_PROACTIVE_FIXTURES.map((fixture) => fixture.id);
  for (let n = 1; n <= 12; n += 1) {
    if (!ids.includes(`P${n}`)) problems.push(`missing fixture P${n}`);
  }
  const paths = new Set(KAT_PROACTIVE_FIXTURES.map((fixture) => fixture.path));
  for (const path of [
    'proactive',
    'registration_morning',
    'registration_evening',
    'spot_open',
    'nudge_saturday',
    'reminder',
    'group_reminder',
    'followup',
    'email_alert',
    'workstream',
  ]) {
    if (!paths.has(path)) problems.push(`no case covers ${path}`);
  }
  const languages = new Set(KAT_PROACTIVE_FIXTURES.map((fixture) => fixture.input.language));
  if (!languages.has('zh')) problems.push('no zh case');
  if (!languages.has('ar')) problems.push('no non-Latin case');
  const p1 = KAT_PROACTIVE_FIXTURES.find((fixture) => fixture.id === 'P1');
  const url = p1.pages[0];
  const pass = katProactiveFailures({
    fixture: p1,
    bubbles: ['Lantern craft at Elm Street library Saturday afternoon?', url],
    written: [fold(`Lantern craft at Elm Street library Saturday afternoon? ${url}`)],
    composed: true,
  });
  if (pass.length > 0) problems.push(`a good draw failed: ${pass.join('; ')}`);
  const shared = katProactiveFailures({
    fixture: p1,
    bubbles: [`Lantern craft Saturday ${url}`],
    written: [fold(`Lantern craft Saturday ${url}`)],
    composed: true,
  });
  if (!shared.some((f) => f.includes('shares a bubble'))) problems.push('a shared page passed');
  const template = katProactiveFailures({
    fixture: p1,
    bubbles: ['Reminder: Lantern craft. Reply YES to book.', url],
    written: [fold('Lantern craft Saturday?')],
    composed: true,
  });
  if (!template.some((f) => f.startsWith('a bubble no model wrote'))) {
    problems.push('code-added copy passed');
  }
  const long = katProactiveFailures({
    fixture: p1,
    bubbles: ['One.', 'Two.', url],
    written: ['One. Two.'],
    composed: true,
  });
  if (!long.some((f) => f.startsWith('bubbles:'))) problems.push('an over-long draw passed');
  const inside = katProactiveFailures({
    fixture: p1,
    bubbles: ['Head to to sign up.', url],
    written: [`Head to ${url} to sign up.`],
    composed: true,
    texts: [`Head to ${url} to sign up.`],
  });
  if (!inside.some((f) => f.endsWith('sits inside a sentence'))) {
    problems.push('a page inside a sentence passed');
  }
  return problems;
}
