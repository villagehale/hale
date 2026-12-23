import { isEnabled } from '@hale/flags';

/**
 * Gemini implicit cache for onboarding. Off unless INTAKE_APPEND_PROMPT_ENABLED
 * is exactly `true`. Dark, the composer sends today's single user JSON.
 * Lit, each call keeps the previous request and appends this turn.
 */

export const INTAKE_APPEND_PROMPT_ENABLED_ENV = 'INTAKE_APPEND_PROMPT_ENABLED';

/** Exact `true`. A trailing newline stays off. */
export function intakeAppendPromptEnabled(): boolean {
  return isEnabled('intake-append-prompt');
}

export interface IntakePromptMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface IntakeAppendPromptLog {
  messages: IntakePromptMessage[];
  /** Full onboarding JSON of the last recorded call, insertion order. */
  lastStateJson: string | null;
}

export const EMPTY_INTAKE_APPEND_PROMPT_LOG: IntakeAppendPromptLog = {
  messages: [],
  lastStateJson: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Fields that changed since the previous onboarding JSON. Unchanged facts stay
 * in the earlier contents; the last message carries the new parent words and
 * only what moved. A key that disappeared is sent as null so it is not dropped.
 */
export function intakeChangedState(previous: unknown, current: unknown): Record<string, unknown> {
  if (!isRecord(current)) return { value: current };
  if (!isRecord(previous)) return { ...current };
  const changed: Record<string, unknown> = {};
  if ('parentWords' in current) changed.parentWords = current.parentWords;
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  for (const key of keys) {
    if (key === 'parentWords') continue;
    const before = previous[key];
    const after = current[key];
    if (sameJson(before, after)) continue;
    if (key === 'facts' && isRecord(before) && isRecord(after)) {
      const facts = intakeChangedState(before, after);
      const { parentWords: _parentWords, ...factChanges } = facts;
      if (Object.keys(factChanges).length > 0) changed.facts = factChanges;
      continue;
    }
    changed[key] = after === undefined ? null : after;
  }
  return changed;
}

export function parseIntakeStateJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Messages for one lit compose. The first call is the full state JSON, the same
 * object the dark path sends. Later calls replay the prior messages byte for
 * byte and put this turn at the end.
 */
export function intakeAppendMessages(input: {
  prior: readonly IntakePromptMessage[];
  lastStateJson: string | null;
  current: unknown;
  currentJson: string;
}): { priorMessages: IntakePromptMessage[]; userMessage: string } {
  if (input.prior.length === 0 || !input.lastStateJson) {
    return { priorMessages: [], userMessage: input.currentJson };
  }
  const previous = parseIntakeStateJson(input.lastStateJson);
  const delta = intakeChangedState(previous, input.current);
  return {
    priorMessages: input.prior.map((message) => ({ role: message.role, content: message.content })),
    userMessage: JSON.stringify(delta),
  };
}

/** The log the next call replays: this request, then Hale's reply when there is one. */
export function intakeAppendPromptLogAfter(input: {
  priorMessages: readonly IntakePromptMessage[];
  userMessage: string;
  currentJson: string;
  haleReply: string | null;
}): IntakeAppendPromptLog {
  const messages: IntakePromptMessage[] = [
    ...input.priorMessages.map((message) => ({ role: message.role, content: message.content })),
    { role: 'user', content: input.userMessage },
  ];
  if (input.haleReply && input.haleReply.trim().length > 0) {
    messages.push({ role: 'assistant', content: input.haleReply });
  }
  return { messages, lastStateJson: input.currentJson };
}

/** The request one lit compose sent, so the next call can replay it. */
export interface IntakeAppendRequest {
  priorMessages: IntakePromptMessage[];
  userMessage: string;
  currentJson: string;
}

/** Prior log fields for a lit compose. Empty when the flag is off or nothing is stored. */
export function priorForIntakeAppend(log: IntakeAppendPromptLog | null | undefined): {
  priorIntakePrompt?: readonly IntakePromptMessage[];
  priorIntakeState?: string | null;
} {
  if (!intakeAppendPromptEnabled() || !log || log.messages.length === 0 || !log.lastStateJson) {
    return {};
  }
  return { priorIntakePrompt: log.messages, priorIntakeState: log.lastStateJson };
}

export function decodeIntakeAppendPromptLog(value: unknown): IntakeAppendPromptLog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...EMPTY_INTAKE_APPEND_PROMPT_LOG, messages: [] };
  }
  const row = value as { messages?: unknown; lastStateJson?: unknown };
  const messages: IntakePromptMessage[] = [];
  if (Array.isArray(row.messages)) {
    for (const entry of row.messages) {
      if (!entry || typeof entry !== 'object') continue;
      const role = (entry as { role?: unknown }).role;
      const content = (entry as { content?: unknown }).content;
      if ((role === 'user' || role === 'assistant') && typeof content === 'string') {
        messages.push({ role, content });
      }
    }
  }
  return {
    messages,
    lastStateJson: typeof row.lastStateJson === 'string' ? row.lastStateJson : null,
  };
}
