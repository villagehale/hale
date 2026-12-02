import Anthropic from '@anthropic-ai/sdk';

/**
 * Why a model call failed, in the only shapes a log may carry: the kind of error, the
 * provider's HTTP status and error type, and its request id. Never the message: a refusal
 * can quote the request, and an auth error the key.
 */
export interface ModelFailure {
  error: string;
  status: number | null;
  type: string | null;
  requestId: string | null;
}

/** The SDK names none of its errors, and a production build renames their classes. */
const BY_STATUS: Record<number, string> = {
  400: 'BadRequestError',
  401: 'AuthenticationError',
  403: 'PermissionDeniedError',
  404: 'NotFoundError',
  409: 'ConflictError',
  422: 'UnprocessableEntityError',
  429: 'RateLimitError',
};
const ERROR_TYPE = /^[a-z_]{1,64}$/;
const REQUEST_ID = /^req_[A-Za-z0-9]{1,64}$/;

function kindOf(err: unknown, status: number | null): string {
  if (status !== null) {
    return BY_STATUS[status] ?? (status >= 500 ? 'InternalServerError' : 'APIError');
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'APIConnectionTimeoutError';
  if (err instanceof Anthropic.APIConnectionError) return 'APIConnectionError';
  if (err instanceof Anthropic.APIUserAbortError) return 'APIUserAbortError';
  return err instanceof Error ? err.name : 'unknown';
}

function matched(value: unknown, shape: RegExp): string | null {
  return typeof value === 'string' && shape.test(value) ? value : null;
}

export function modelFailure(err: unknown): ModelFailure {
  const frame = (err ?? {}) as {
    status?: unknown;
    request_id?: unknown;
    error?: { error?: { type?: unknown } };
  };
  const status = typeof frame.status === 'number' ? frame.status : null;
  return {
    error: kindOf(err, status),
    status,
    type: matched(frame.error?.error?.type, ERROR_TYPE),
    requestId: matched(frame.request_id, REQUEST_ID),
  };
}

/** One line per failed call, from the one place every client goes through. */
export function logModelFailure(call: { stage?: string; model: string }, err: unknown): void {
  const line = { stage: call.stage ?? null, model: call.model, ...modelFailure(err) };
  // A call Hale itself gave up on is named by whoever gave up on it.
  if (line.error === 'APIUserAbortError') console.warn(line, 'model call aborted');
  else console.error(line, 'model call failed');
}
