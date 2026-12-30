/**
 * Lit intake append for evals that drive the onboarding composer.
 * The flag is armed through @hale/flags so the eval file does not name the env.
 * Request bytes come from friend-voice's intakeComposerAppend, the same helper
 * the live composer uses.
 *
 * `--append-on` (the default) records and replays the lit append request.
 * `--append-off` leaves the flag off, which is the Prod path: one user JSON.
 * One shared ledger may run up to SHARED_RECORDING_CAP_USD across suites.
 */

export const SHARED_RECORDING_CAP_USD = 13;

export function intakeAppendMode(argv = process.argv) {
  const on = argv.includes('--append-on');
  const off = argv.includes('--append-off');
  if (on && off) {
    throw new Error('pass only one of --append-on or --append-off');
  }
  return off ? 'off' : 'on';
}

export async function armIntakeAppendEval(importTs, catalogSrc, argv = process.argv) {
  const mode = intakeAppendMode(argv);
  const catalog = await importTs(catalogSrc);
  if (mode === 'on') {
    catalog.armExactForEval('intake-append-prompt');
    return mode;
  }
  const spec = catalog.FLAG_BY_KEY['intake-append-prompt'];
  process.env[spec.env] = '';
  return mode;
}

/** Later-turn append replay is the lit path. Flag off keeps the fixture input. */
export function withAppendMode(voice, append, input, mode) {
  if (mode !== 'on') return input;
  return withLaterTurnAppend(voice, append, input);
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

/**
 * A later turn replays the previous request and Hale's reply, the way a live
 * append turn does. A first turn stays the full current JSON, including when
 * the fixture lists the current parent message in recentTurns. A caller that
 * already attached a prior log is left alone.
 */
export function withLaterTurnAppend(voice, append, input) {
  if ((input.priorIntakePrompt?.length ?? 0) > 0 && input.priorIntakeState) return input;
  const turns = Array.isArray(input.recentTurns) ? [...input.recentTurns] : [];
  if (turns.length === 0) return input;

  // Live recentTurns can include the current inbound. That message is this
  // turn's parentWords, not an earlier request.
  const trailing = turns.at(-1);
  if (
    trailing?.role === 'parent' &&
    String(trailing.body ?? '') === String(input.parentWords ?? '')
  ) {
    turns.pop();
  }
  if (turns.length === 0) return input;

  let haleReply = null;
  if (turns.at(-1)?.role === 'hale') {
    haleReply = String(turns.pop()?.body ?? '');
  }

  let priorParentWords = '';
  if (turns.at(-1)?.role === 'parent') {
    priorParentWords = String(turns.pop()?.body ?? '');
  } else if (input.search?.ran === true) {
    // The find returned on this speak. The previous request was the same ask.
    priorParentWords = String(input.parentWords ?? '');
  }

  const {
    priorIntakePrompt: _priorPrompt,
    priorIntakeState: _priorState,
    retry: _retry,
    search,
    findPending,
    findGroups,
    findLines,
    ...rest
  } = input;
  // The find that returned on this speak was not on the previous request.
  const prior = {
    ...rest,
    parentWords: priorParentWords,
    recentTurns: turns,
    ...(input.search?.ran === true
      ? { findLines: [] }
      : {
          ...('findLines' in input ? { findLines } : {}),
          ...('search' in input ? { search } : {}),
          ...('findPending' in input ? { findPending } : {}),
          ...('findGroups' in input ? { findGroups } : {}),
        }),
  };

  const priorAppend = voice.intakeComposerAppend(prior);
  const log = append.intakeAppendPromptLogAfter({
    priorMessages: priorAppend.priorMessages ?? [],
    userMessage: priorAppend.userMessage,
    currentJson: priorAppend.currentJson,
    haleReply,
  });
  return { ...input, ...append.priorForIntakeAppend(log) };
}
