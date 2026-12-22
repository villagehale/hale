/**
 * Gemini implicit caching matches a request from the first token. Family context
 * used to put the memory-brief clock and the latest parent question ahead of the
 * transcript, so every turn rewrote the prefix. This keeps the same fields and
 * moves the per-turn ones to the end.
 */

const TAIL_KEYS = [
  'standingQuestions',
  'calendarYes',
  'signupAskUnmoved',
  'rejectedLastAttempt',
  'arrivedTogether',
  'arrivedMedia',
  'arrivedContacts',
  'arrivedContactsTruncated',
  'photoFacts',
  'capabilityCorrections',
  'unread',
  'localNow',
  'forecast',
  'nowIso',
  'question',
] as const;

const TAIL = new Set<string>(TAIL_KEYS);

function isFamilyAgentContext(value: object): boolean {
  return 'transcript' in value || 'nowIso' in value || 'memoryBrief' in value;
}

function orderMemoryBrief(brief: unknown): unknown {
  if (brief === null || typeof brief !== 'object' || Array.isArray(brief)) return brief;
  const record = brief as Record<string, unknown>;
  const { asOf, status, text, digestFreshness, ...rest } = record;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(digestFreshness !== undefined ? { digestFreshness } : {}),
    ...rest,
    ...(asOf !== undefined ? { asOf } : {}),
  };
}

/** Family-agent context with stable fields first and this turn's clock and question last. */
export function orderAgentContext(context: unknown): unknown {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return context;
  if (!isFamilyAgentContext(context)) return context;
  const record = context as Record<string, unknown>;
  const head: string[] = [];
  for (const key of Object.keys(record)) {
    if (key === 'memoryBrief' || TAIL.has(key)) continue;
    if (record[key] === undefined) continue;
    head.push(key);
  }
  const transcriptEnd = Math.max(
    head.lastIndexOf('transcript'),
    head.lastIndexOf('transcriptSummary'),
  );
  const ordered: Record<string, unknown> = {};
  const placeBrief = () => {
    if (!('memoryBrief' in record) || record.memoryBrief === undefined) return;
    ordered.memoryBrief = orderMemoryBrief(record.memoryBrief);
  };
  if (transcriptEnd < 0) {
    for (const key of head) ordered[key] = record[key];
    placeBrief();
  } else {
    head.forEach((key, index) => {
      ordered[key] = record[key];
      if (index === transcriptEnd) placeBrief();
    });
  }
  for (const key of TAIL_KEYS) {
    if (key in record && record[key] !== undefined) ordered[key] = record[key];
  }
  return ordered;
}

export function serializeAgentContext(context: unknown): string {
  return JSON.stringify(orderAgentContext(context));
}
