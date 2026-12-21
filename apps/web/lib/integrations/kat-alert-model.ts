import type { AgentClient } from '@hale/agent';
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
 * Bedrock.
 */
export const KAT_ALERT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const KAT_ALERT_ROUTE = `gemini:${KAT_ALERT_GEMINI_MODEL}`;

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Route env for one Kat alert client. A process-wide Claude or gateway route cannot move it. */
export function katAlertRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MODEL_FALLBACK_') || key === 'MODEL_ROUTES' || key === 'LLM_PROVIDER') {
      env[key] = undefined;
    }
  }
  env.MODEL_ROUTE_PARENT_REPLY = KAT_ALERT_ROUTE;
  env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT = KAT_ALERT_ROUTE;
  const geminiKey = nonempty(base.GEMINI_API_KEY) ?? nonempty(base.GOOGLE_GENERATIVE_AI_API_KEY);
  if (geminiKey) env.GEMINI_API_KEY = geminiKey;
  else env.GEMINI_API_KEY = undefined;
  return env;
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

/** The 1:1 kid calendar notice. Other spoken lines keep their own client. */
export function katCalendarKidNoticeClient(): AgentClient {
  calendarClient ??= createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'spoken_line',
    taskClass: 'parent_reply',
  });
  return calendarClient;
}
