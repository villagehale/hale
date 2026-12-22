import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOT_SMS_CLIENT_OPTIONS } from '~/lib/pipeline/client';
import {
  KAT_ALERT_GEMINI_MODEL,
  KAT_ALERT_ROUTE,
  createKatAlertClient,
  katAlertRouteEnv,
} from './kat-alert-model';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Kat alert model pin', () => {
  it('pins Gemini 4 hydrogen and drops a Claude or gateway route', () => {
    expect(KAT_ALERT_GEMINI_MODEL).toBe('gemini-4-hydrogen');
    expect(KAT_ALERT_ROUTE).toBe('gemini:gemini-4-hydrogen');
    const env = katAlertRouteEnv({
      GEMINI_API_KEY: 'present',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
      MODEL_ROUTE_PARENT_REPLY: 'gateway:anthropic/claude-sonnet-5.5',
      MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-opus-4-6',
      MODEL_ROUTES: '{"parent_reply":"bedrock:claude-haiku-4-5"}',
      LLM_PROVIDER: 'bedrock',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe(KAT_ALERT_ROUTE);
    expect(env.MODEL_ROUTE_PARENT_REPLY).toBe(KAT_ALERT_ROUTE);
    expect(env.MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT).toBeUndefined();
    expect(env.MODEL_ROUTES).toBeUndefined();
    expect(env.LLM_PROVIDER).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBe('present');
  });

  it('serves a Claude lane id as Gemini 4 hydrogen and does not fail over', async () => {
    const urls: string[] = [];
    vi.stubEnv('GEMINI_API_KEY', 'AQ.test-no-network');
    vi.stubEnv('MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT', 'bedrock:claude-haiku-4-5');
    vi.stubEnv('MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT', 'bedrock:claude-opus-4-6');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        urls.push(String(url));
        return new Response('unavailable', { status: 503 });
      }),
    );
    const client = createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, {
      stage: 'classify_event',
      taskClass: 'background_classify_extract',
    });
    await expect(
      client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow();
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(urls.every((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(
      urls.some((url) => /claude|anthropic|amazonaws|ai-gateway|gemini-3\.8-flash/.test(url)),
    ).toBe(false);
  });

  it('wires email and calendar alerts off pipelineClient and Bedrock', () => {
    const sync = readFileSync(new URL('../cron/connector-sync.ts', import.meta.url), 'utf8');
    const spoken = readFileSync(new URL('../channel/spoken-line.ts', import.meta.url), 'utf8');
    expect(sync).toContain('katEmailAlertClient()');
    expect(sync).toContain('katAlertRouteEnv()');
    expect(sync).toContain('failover: false');
    expect(sync).toContain('readGmailScreen');
    expect(sync).toContain('gmailScreenInput');
    expect(sync).not.toContain("join(' ').slice(0, 500)");
    expect(sync).not.toMatch(/classify:[\s\S]{0,400}pipelineClient\(\)/);
    expect(sync).not.toMatch(/composeEmailAlertNotice\(pipelineClient\(\)/);
    expect(sync).not.toMatch(/composeAppointmentJudgment\(pipelineClient\(\)/);
    expect(spoken).toContain('katCalendarKidNoticeClient()');
    expect(spoken).toContain('request.purpose === CALENDAR_KID_CHANGE');
    expect(sync).not.toContain('pipelineClient()');
    const hybrid = readFileSync(new URL('./kid-relevance/hybrid.ts', import.meta.url), 'utf8');
    expect(hybrid).toContain("result.choice === 'unsure'");
    expect(hybrid).toContain('gemini:gemini-4-hydrogen');
    expect(hybrid).not.toMatch(/bedrock:|claude-haiku|claude-sonnet/);
    expect(sync).toContain('extractTravelBooking(input, katEmailAlertClient())');
    expect(sync).toContain('createKatAlertClient(EVENT_NOTES_CLIENT_OPTIONS');

    const schedule = readFileSync(new URL('./team-schedule/apply.ts', import.meta.url), 'utf8');
    expect(schedule).toContain('katEmailAlertClient()');
    expect(schedule).not.toContain('pipelineClient()');

    const route = readFileSync(
      new URL('../../app/api/events/ingest/route.ts', import.meta.url),
      'utf8',
    );
    expect(route).toContain('isEmailCalendarClassifierSource');
    expect(route).toContain('katEmailAlertClient()');

    const invite = readFileSync(
      new URL('../loop/voice/calendar-invite-voice.ts', import.meta.url),
      'utf8',
    );
    const cancel = readFileSync(
      new URL('../loop/voice/calendar-cancel-voice.ts', import.meta.url),
      'utf8',
    );
    const write = readFileSync(
      new URL('../channel/calendar-write/send.ts', import.meta.url),
      'utf8',
    );
    expect(invite).toContain('createKatAlertClient(');
    expect(cancel).toContain('createKatAlertClient(');
    expect(write).toContain("createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, { stage: 'notice' })");
    expect(invite).not.toContain('budgetedAnthropic(');
    expect(cancel).not.toContain('budgetedAnthropic(');
    expect(write).not.toContain('budgetedAnthropic(');

    for (const name of [
      'rejudge-gmail-verdicts.ts',
      'booked-detection-dry-run.ts',
      'kid-relevance-backfill.ts',
    ]) {
      const script = readFileSync(new URL(`../../scripts/${name}`, import.meta.url), 'utf8');
      expect(script, name).toContain('createKatAlertClient(');
      expect(script, name).not.toContain('budgetedAnthropic(');
    }
  });
});
