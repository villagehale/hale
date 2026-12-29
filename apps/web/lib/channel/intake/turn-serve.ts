import { copyServedCall, type ServedModelCall } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { servedCallsThisTurn } from '~/lib/analytics/llm-trace';

/**
 * Record which provider served this onboarding turn. Coach writes the same
 * fact on `agent_runs`; intake has no family yet, so the row lives here.
 * A turn that made no model call writes nothing. A write failure is logged
 * and does not change the reply (rule #11: the absence is named).
 */
export async function recordOnboardingTurnServe(
  database: Database,
  providerMessageId: string | null | undefined,
  calls: readonly ServedModelCall[] = servedCallsThisTurn(),
): Promise<void> {
  const servedCalls = calls.map((call) => copyServedCall(call));
  const last = servedCalls[servedCalls.length - 1];
  if (!providerMessageId || !last) {
    console.info(
      {
        event: 'onboarding_turn_served',
        provider: last?.provider ?? null,
        model: last?.model ?? null,
        outcome: last ? 'unrecorded' : 'no_model_call',
        recorded: false,
      },
      'onboarding turn served',
    );
    return;
  }
  try {
    await database
      .insert(schema.smsIntakeTurnServes)
      .values({
        providerMessageId,
        servedProvider: last.provider,
        servedModel: last.model,
        servedCalls,
      })
      .onConflictDoUpdate({
        target: schema.smsIntakeTurnServes.providerMessageId,
        set: {
          servedProvider: last.provider,
          servedModel: last.model,
          servedCalls,
        },
      });
    console.info(
      {
        event: 'onboarding_turn_served',
        provider: last.provider,
        model: last.model,
        outcome: 'ok',
        recorded: true,
        calls: servedCalls.length,
      },
      'onboarding turn served',
    );
  } catch (err) {
    console.error(
      {
        event: 'onboarding_turn_served',
        provider: last.provider,
        model: last.model,
        outcome: 'record_failed',
        recorded: false,
        errorKind: err instanceof Error && err.name.length > 2 ? err.name : 'Error',
      },
      'onboarding turn serve not recorded',
    );
  }
}
