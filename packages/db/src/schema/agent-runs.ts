import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { actions } from './actions.js';
import { agentNameEnum, agentRunStatusEnum } from './enums.js';
import { events } from './events.js';
import { families } from './families.js';

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'set null' }),
    actionId: uuid('action_id').references(() => actions.id, { onDelete: 'set null' }),
    agentName: agentNameEnum('agent_name').notNull(),
    modelUsed: text('model_used').notNull(),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    latencyMs: integer('latency_ms'),
    promptCacheHit: boolean('prompt_cache_hit'),
    /** Tokens read from the prompt cache. NULL when the writer does not measure it. */
    cacheReadTokens: integer('cache_read_tokens'),
    /** Tokens written to the prompt cache. NULL when the writer does not measure it. */
    cacheWriteTokens: integer('cache_write_tokens'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    status: agentRunStatusEnum('status').notNull().default('in_progress'),
    parentRunId: uuid('parent_run_id'),
    /** Langfuse trace id for cross-reference. */
    langfuseTraceId: text('langfuse_trace_id'),
    /**
     * Provider that served the last model call on this turn, after routing and
     * failover. NULL when the turn made no model call. `model_used` is the id
     * the run was priced as. For a Gmail or calendar classifier that is the
     * served Gemini id, not the skill's Claude lane id.
     */
    servedProvider: text('served_provider'),
    /** Model id that served the last call. Pair with served_provider. */
    servedModel: text('served_model'),
    /** Every served call on the turn, in order. Failover entries also carry the Gemini miss. */
    servedCalls: jsonb('served_calls').$type<
      | {
          provider: string;
          model: string;
          latencyMs?: number;
          outcome?: 'ok' | 'failed' | 'failover';
          httpStatus?: number | null;
          errorKind?: string | null;
          timeoutReason?: string | null;
          geminiRetry?: boolean;
        }[]
      | null
    >(),
  },
  (table) => ({
    familyCostIdx: index('agent_runs_family_cost_idx').on(
      table.familyId,
      table.startedAt,
      table.costUsd,
    ),
    eventIdx: index('agent_runs_event_idx').on(table.eventId),
  }),
);

export type AgentRun = typeof agentRuns.$inferSelect;
export type NewAgentRun = typeof agentRuns.$inferInsert;
