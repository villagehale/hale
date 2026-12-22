import {
  type AgentClient,
  EMAIL_CALENDAR_GEMINI_MODEL,
  EMAIL_CALENDAR_ROUTE,
  emailCalendarRouteEnv,
} from '@hale/agent';
import type { HaleStage } from '~/lib/analytics/llm-trace';
import {
  type AnthropicBudget,
  HOT_SMS_CLIENT_OPTIONS,
  type ModelTaskClass,
  budgetedAnthropic,
} from '~/lib/pipeline/client';

/**
 * Kat email and calendar alerts run on Gemini 4 on GCP (`hale-499819`).
 * Never Claude, never Gateway Gemini, never `gemini-3.8-flash`.
 *
 * The skill lane id in the Anthropic-shaped request stays the skill's task id so
 * recorded eval caches still hit. `pinModel` replaces that id with this route
 * before the HTTP call. Failover is off, so a Gemini miss cannot continue on
 * Bedrock. The route itself is `emailCalendarRouteEnv` in `@hale/agent`, shared
 * with the worker classifier so the two pins cannot drift.
 */
export const KAT_ALERT_GEMINI_MODEL = EMAIL_CALENDAR_GEMINI_MODEL;
export const KAT_ALERT_ROUTE = EMAIL_CALENDAR_ROUTE;

/** Route env for one Kat alert client. A process-wide Claude or gateway route cannot move it. */
export function katAlertRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return emailCalendarRouteEnv(base);
}

export function createKatAlertClient(
  budget: AnthropicBudget,
  trace: {
    stage?: HaleStage;
    taskClass?: ModelTaskClass;
    env?: Record<string, string | undefined>;
  } = {},
): AgentClient {
  return budgetedAnthropic(budget, {
    stage: trace.stage,
    taskClass: trace.taskClass,
    env: katAlertRouteEnv(trace.env),
    failover: false,
  });
}

let emailClient: AgentClient | undefined;
let calendarClient: AgentClient | undefined;

/** Extract, appointment judge, and notice writer for the email-alert sweep. */
export function katEmailAlertClient(): AgentClient {
  emailClient ??= createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'classify_event',
    taskClass: 'background_classify_extract',
  });
  return emailClient;
}

/** True when `client` is the cached email-alert client, not an injected fake. */
export function isKatEmailAlertClient(client: AgentClient): boolean {
  return emailClient !== undefined && client === emailClient;
}

/** The 1:1 kid calendar notice. Other spoken lines keep their own client. */
export function katCalendarKidNoticeClient(): AgentClient {
  calendarClient ??= createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'spoken_line',
    taskClass: 'parent_reply',
  });
  return calendarClient;
}
