import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logModelFailure, modelFailure } from './model-failure.js';

const SAID = 'Maya is four and we live at 12 Fake St';
const KEY = 'sk-ant-api03-not-a-real-key';
const refusal = (status: number, type: string, message: string) =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type, message } }, undefined, {
    'request-id': 'req_011CSabc',
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('why a model call failed', () => {
  it.each([
    [400, 'invalid_request_error', 'Your credit balance is too low to access', 'BadRequestError'],
    [401, 'authentication_error', `invalid x-api-key ${KEY}`, 'AuthenticationError'],
    [403, 'permission_error', 'no access', 'PermissionDeniedError'],
    [404, 'not_found_error', 'model: claude-nothing', 'NotFoundError'],
    [409, 'conflict_error', 'conflict', 'ConflictError'],
    [413, 'request_too_large', 'too large', 'APIError'],
    [422, 'invalid_request_error', `unprocessable: ${SAID}`, 'UnprocessableEntityError'],
    [429, 'rate_limit_error', 'slow down', 'RateLimitError'],
    [500, 'api_error', 'internal', 'InternalServerError'],
    [529, 'overloaded_error', 'Overloaded', 'InternalServerError'],
  ])('%i %s is named, with its request id', (status, type, message, error) => {
    expect(modelFailure(refusal(status, type, message))).toEqual({
      error,
      status,
      type,
      requestId: 'req_011CSabc',
    });
  });

  it.each([
    [new Anthropic.APIConnectionTimeoutError(), 'APIConnectionTimeoutError'],
    [new Anthropic.APIConnectionError({ message: SAID }), 'APIConnectionError'],
    [new Anthropic.APIUserAbortError(), 'APIUserAbortError'],
    [new TypeError(SAID), 'TypeError'],
    [SAID, 'unknown'],
    [null, 'unknown'],
    [undefined, 'unknown'],
  ])('a call the provider never answered has only a kind: %#', (err, error) => {
    expect(modelFailure(err)).toEqual({ error, status: null, type: null, requestId: null });
  });

  it('takes no words for an error type or a request id', () => {
    const odd = Object.assign(new Error(SAID), {
      status: 400,
      request_id: SAID,
      error: { error: { type: SAID, message: SAID } },
    });
    expect(modelFailure(odd)).toEqual({
      error: 'BadRequestError',
      status: 400,
      type: null,
      requestId: null,
    });
  });
});

describe('the line it logs', () => {
  it('names the stage and the model, and nothing anyone said', () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = refusal(400, 'invalid_request_error', `${SAID} ${KEY}`);
    logModelFailure({ stage: 'opt_out', model: 'claude-x' }, err);
    expect(failed.mock.calls).toEqual([
      [
        {
          stage: 'opt_out',
          model: 'claude-x',
          error: 'BadRequestError',
          status: 400,
          type: 'invalid_request_error',
          requestId: 'req_011CSabc',
        },
        'model call failed',
      ],
    ]);
    expect(JSON.stringify(failed.mock.calls)).not.toMatch(/Maya|Fake St|sk-ant/);
  });

  it('is a warning for a call Hale itself gave up on', () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logModelFailure({ model: 'claude-x' }, new Anthropic.APIUserAbortError());
    expect(failed).not.toHaveBeenCalled();
    expect(warned.mock.calls).toEqual([
      [expect.objectContaining({ stage: null, error: 'APIUserAbortError' }), 'model call aborted'],
    ]);
  });
});
