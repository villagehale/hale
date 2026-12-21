import { describe, expect, it } from 'vitest';
import {
  EMAIL_CALENDAR_GEMINI_MODEL,
  EMAIL_CALENDAR_ROUTE,
  emailCalendarRecordedModel,
  emailCalendarRouteEnv,
  isEmailCalendarClassifierSource,
} from './email-calendar-route.js';

describe('email and calendar route', () => {
  it('names Gemini 4 hydrogen and only gmail and gcal', () => {
    expect(EMAIL_CALENDAR_GEMINI_MODEL).toBe('gemini-4-hydrogen');
    expect(EMAIL_CALENDAR_ROUTE).toBe('gemini:gemini-4-hydrogen');
    expect(isEmailCalendarClassifierSource('gmail')).toBe(true);
    expect(isEmailCalendarClassifierSource('gcal')).toBe(true);
    expect(isEmailCalendarClassifierSource('gdrive')).toBe(false);
    expect(isEmailCalendarClassifierSource('email')).toBe(false);
  });

  it('drops a Claude, gateway, or Bedrock route', () => {
    const env = emailCalendarRouteEnv({
      GEMINI_API_KEY: 'present',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
      MODEL_ROUTE_PARENT_REPLY: 'gateway:anthropic/claude-sonnet-5.5',
      MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-opus-4-6',
      MODEL_FALLBACK_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
      MODEL_ROUTES: '{"parent_reply":"bedrock:claude-haiku-4-5"}',
      LLM_PROVIDER: 'bedrock',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe(EMAIL_CALENDAR_ROUTE);
    expect(env.MODEL_ROUTE_PARENT_REPLY).toBe(EMAIL_CALENDAR_ROUTE);
    expect(env.MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT).toBeUndefined();
    expect(env.MODEL_FALLBACK_PARENT_REPLY).toBeUndefined();
    expect(env.MODEL_ROUTES).toBeUndefined();
    expect(env.LLM_PROVIDER).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBe('present');
  });

  it('records the served model for gmail and gcal, and the lane id otherwise', () => {
    const served = [{ model: 'gemini-4-hydrogen' }];
    expect(emailCalendarRecordedModel('gmail', 'claude-sonnet-5-5', served, true)).toBe(
      'gemini-4-hydrogen',
    );
    expect(emailCalendarRecordedModel('gcal', 'claude-sonnet-5-5', [], true)).toBe(
      'gemini-4-hydrogen',
    );
    expect(emailCalendarRecordedModel('gmail', 'claude-sonnet-5-5', [], false)).toBe(
      'claude-sonnet-5-5',
    );
    expect(emailCalendarRecordedModel('gdrive', 'claude-sonnet-5-5', served, true)).toBe(
      'claude-sonnet-5-5',
    );
  });
});
