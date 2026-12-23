/**
 * Gemini implicit caching matches a request from the first token. Family context
 * used to put the memory-brief clock and the latest parent question ahead of the
 * transcript, so every turn rewrote the prefix. Onboarding JSON used to start
 * with `step`, which changes as the walk moves, so the stable system prompt
 * after contents could not cache. This keeps the same fields and moves the
 * per-turn and step-dependent ones to the end.
 *
 * Eval recordings hashed each builder's insertion-order JSON. The Gemini send
 * order is applied on the wire, after that hash, so an ordering-only change does
 * not move a replay key.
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
];

const TAIL = new Set(TAIL_KEYS);

// Stable across onboarding steps. `order` is the walk for this deployment.
// Family facts change when the parent answers, not because the step label moved.
const FRIEND_VOICE_HEAD = ['languageHint', 'address', 'introduce', 'order', 'facts'];

const FRIEND_VOICE_HEAD_SET = new Set(FRIEND_VOICE_HEAD);

// These move with the step: place, ages, kids_names, activities, google, schedule.
// #2022 left `step` first, so two calls shared only `{"step":"`.
const FRIEND_VOICE_STEP = [
  'step',
  'known',
  'missing',
  'closed',
  'lastAsk',
  'holdOffers',
  'answering',
  'alsoOpen',
  'next',
];

const FRIEND_VOICE_STEP_SET = new Set(FRIEND_VOICE_STEP);

const FRIEND_VOICE_TAIL = [
  'recentTurns',
  'parentWords',
  'occasion',
  'lastInbound',
  'reading',
  'retry',
];

const FRIEND_VOICE_TAIL_SET = new Set(FRIEND_VOICE_TAIL);

// Inside facts, these appear or change with the step or the clock.
const FRIEND_VOICE_FACT_TAIL = ['today', 'access', 'googleLink', 'upcomingDays'];

const FRIEND_VOICE_FACT_TAIL_SET = new Set(FRIEND_VOICE_FACT_TAIL);

const FRIEND_VOICE_RECORDED_KEYS = [
  'step',
  'languageHint',
  'address',
  'introduce',
  'parentWords',
  'occasion',
  'lastInbound',
  'recentTurns',
  'order',
  'known',
  'missing',
  'closed',
  'lastAsk',
  'holdOffers',
  'answering',
  'reading',
  'alsoOpen',
  'next',
  'facts',
  'retry',
];

const FRIEND_VOICE_FACT_KEYS = [
  'placeLabel',
  'zipTown',
  'placeAmbiguous',
  'catalogOutside',
  'coarseCodeAsked',
  'agesLabel',
  'ageMonths',
  'children',
  'findLines',
  'search',
  'findPending',
  'findGroups',
  'activity',
  'day',
  'parentName',
  'parentRole',
  'coParentRoleLikely',
  'connector',
  'granted',
  'synced',
  'today',
  'upcomingDays',
  'scheduled',
  'coparentJoin',
  'coparentGroup',
  'currency',
  'photo',
  'householdGroup',
  'identity',
  'access',
  'kidActivities',
  'googleLink',
  'registrationOpening',
  'openingStatesDate',
  'activitiesAsked',
];

function isFamilyAgentContext(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    ('transcript' in value || 'nowIso' in value || 'memoryBrief' in value)
  );
}

function isFriendVoiceContext(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'step' in value &&
    'parentWords' in value &&
    'recentTurns' in value &&
    'facts' in value
  );
}

function orderMemoryBrief(brief) {
  if (brief === null || typeof brief !== 'object' || Array.isArray(brief)) return brief;
  const { asOf, status, text, digestFreshness, ...rest } = brief;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(digestFreshness !== undefined ? { digestFreshness } : {}),
    ...rest,
    ...(asOf !== undefined ? { asOf } : {}),
  };
}

function placeKnownKeys(record, keys) {
  const ordered = {};
  for (const key of keys) {
    if (key in record && record[key] !== undefined) ordered[key] = record[key];
  }
  for (const key of Object.keys(record)) {
    if (key in ordered || record[key] === undefined) continue;
    ordered[key] = record[key];
  }
  return ordered;
}

/** Family-agent context with stable fields first and this turn's clock and question last. */
export function orderAgentContext(context) {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return context;
  if (!isFamilyAgentContext(context)) return context;
  const record = context;
  const head = [];
  for (const key of Object.keys(record)) {
    if (key === 'memoryBrief' || TAIL.has(key)) continue;
    if (record[key] === undefined) continue;
    head.push(key);
  }
  const transcriptEnd = Math.max(
    head.lastIndexOf('transcript'),
    head.lastIndexOf('transcriptSummary'),
  );
  const ordered = {};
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

export function serializeAgentContext(context) {
  return JSON.stringify(orderAgentContext(context));
}

/** Insertion-order JSON the eval recordings hashed. Independent of Gemini send order. */
export function canonicalAgentContextJson(context) {
  return JSON.stringify(context);
}

function orderFriendVoiceFacts(facts) {
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) return facts;
  const ordered = {};
  for (const key of Object.keys(facts)) {
    if (FRIEND_VOICE_FACT_TAIL_SET.has(key)) continue;
    if (facts[key] === undefined) continue;
    ordered[key] = facts[key];
  }
  for (const key of FRIEND_VOICE_FACT_TAIL) {
    if (key in facts && facts[key] !== undefined) ordered[key] = facts[key];
  }
  return ordered;
}

function placeFriendVoiceKeys(ordered, record, keys) {
  for (const key of keys) {
    if (key in record && record[key] !== undefined) {
      ordered[key] = key === 'facts' ? orderFriendVoiceFacts(record.facts) : record[key];
    }
  }
}

export function orderFriendVoiceContext(context) {
  if (!isFriendVoiceContext(context)) return context;
  const record = context;
  const ordered = {};
  placeFriendVoiceKeys(ordered, record, FRIEND_VOICE_HEAD);
  for (const key of Object.keys(record)) {
    if (
      FRIEND_VOICE_HEAD_SET.has(key) ||
      FRIEND_VOICE_STEP_SET.has(key) ||
      FRIEND_VOICE_TAIL_SET.has(key) ||
      record[key] === undefined
    ) {
      continue;
    }
    ordered[key] = record[key];
  }
  placeFriendVoiceKeys(ordered, record, FRIEND_VOICE_STEP);
  placeFriendVoiceKeys(ordered, record, FRIEND_VOICE_TAIL);
  return ordered;
}

export function serializeFriendVoiceContext(context) {
  return JSON.stringify(orderFriendVoiceContext(context));
}

function recordedFriendVoiceFacts(facts) {
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) return facts;
  return placeKnownKeys(facts, FRIEND_VOICE_FACT_KEYS);
}

/** Main's friendVoiceContext insertion order, which the intake recordings hashed. */
export function recordedFriendVoiceContext(context) {
  if (!isFriendVoiceContext(context)) return context;
  const recorded = placeKnownKeys(context, FRIEND_VOICE_RECORDED_KEYS);
  if ('facts' in recorded) recorded.facts = recordedFriendVoiceFacts(recorded.facts);
  return recorded;
}

export function canonicalFriendVoiceJson(context) {
  return JSON.stringify(recordedFriendVoiceContext(context));
}

/**
 * User JSON as Gemini should see it: stable fields first, this turn's clock and
 * latest message last. Non-JSON and unrelated objects stay unchanged.
 */
export function geminiUserText(text) {
  if (typeof text !== 'string' || text.length === 0 || text[0] !== '{') return text;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (isFriendVoiceContext(parsed)) return serializeFriendVoiceContext(parsed);
  if (isFamilyAgentContext(parsed)) return serializeAgentContext(parsed);
  return text;
}

/**
 * Replay-key JSON. Friend-voice objects hash in the recorded insertion order even
 * when the live send order differs. Family objects keep the builder insertion
 * order the recordings already hashed.
 */
export function canonicalEvalUserContent(text) {
  if (typeof text !== 'string' || text.length === 0 || text[0] !== '{') return text;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (isFriendVoiceContext(parsed)) return canonicalFriendVoiceJson(parsed);
  return text;
}
