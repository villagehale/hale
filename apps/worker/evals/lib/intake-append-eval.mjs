/**
 * Lit intake append for evals that drive the onboarding composer.
 * The flag is armed through @hale/flags so the eval file does not name the env.
 * Request bytes come from friend-voice's intakeComposerAppend, the same helper
 * the live composer uses.
 */

export async function armIntakeAppendEval(importTs, catalogSrc) {
  const { armExactForEval } = await importTs(catalogSrc);
  armExactForEval('intake-append-prompt');
}

export function appendCall(voice, input) {
  return voice.intakeComposerAppend(input);
}

export function withAppendPrior(append, input, log) {
  return { ...input, ...append.priorForIntakeAppend(log) };
}

export function rememberAppend(append, request, haleReply) {
  return append.intakeAppendPromptLogAfter({
    priorMessages: request.priorMessages,
    userMessage: request.userMessage,
    currentJson: request.currentJson,
    haleReply,
  });
}

export function countingCacheMisses() {
  return process.argv.includes('--count-misses') || process.env.EVAL_COUNT_MISSES === '1';
}

export function appendCallFields(voice, input) {
  const append = voice.intakeComposerAppend(input);
  return {
    userMessage: append.userMessage,
    ...(append.priorMessages.length > 0 ? { priorMessages: append.priorMessages } : {}),
    append,
  };
}
