// A content-addressed AgentClient for an eval that runs the real product code: the
// runtime builds its own requests (skill, lane, tool schema) and this answers each from
// the eval cache, keyed on the request itself. `--cached-only` exits 1 on a miss and
// calls no model. A live run records the miss with the time the call took.
//
// Shared by the Kat evals (run-kat-reply-eval.mjs, run-kat-proactive-eval.mjs), so a
// recorded call is keyed the same way wherever it is replayed.

import {
  DRY_SUBJECT_PLAN,
  cacheGet,
  cacheKey,
  cachePut,
  dryRequestPlanEntry,
  dryStandInText,
  evalRunTag,
  evalSubjectRequest,
  isDryRun,
  noteUsage,
  withoutMessageCacheMarkers,
} from './harness.mjs';
import { EvalCacheMiss } from './needs-rerecord.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `onElapsed(ms)` hears each call's model time, recorded or live. `replayTiming` waits
 * a recorded call's own duration on replay, for an eval that grades time.
 */
export function cachedAgentClient(tag, cachedOnly, getClient, cost, options = {}) {
  const { onElapsed = () => {}, replayTiming = false } = options;
  return {
    messages: {
      async create(params) {
        const request = evalSubjectRequest(params);
        const canonical = JSON.stringify({
          model: request.model,
          system: request.system,
          tools: request.tools,
          messages: withoutMessageCacheMarkers(request.messages),
          max_tokens: request.max_tokens,
          thinking: request.thinking,
          output_config: request.output_config,
        });
        const key = cacheKey(evalRunTag(`${tag}:agent`), canonical);
        const cached = await cacheGet(key);
        if (isDryRun()) {
          DRY_SUBJECT_PLAN.push({
            ...dryRequestPlanEntry(`${tag}:agent`, request),
            cached: Boolean(cached),
          });
          if (!cached) {
            return {
              id: 'dry',
              type: 'message',
              role: 'assistant',
              model: request.model,
              content: [{ type: 'text', text: dryStandInText(request.max_tokens ?? 1024) }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          }
        }
        // A live run that grades time re-records an entry from before timings were
        // kept, so every recorded call can replay its own duration.
        if (
          cached &&
          (!replayTiming || cached.elapsedMs !== undefined || cachedOnly || isDryRun())
        ) {
          onElapsed(cached.elapsedMs ?? 0);
          if (replayTiming) await sleep(cached.elapsedMs ?? 0);
          return cached.response;
        }
        if (cachedOnly) {
          if (options.onMiss === 'throw') throw new EvalCacheMiss(tag, key);
          console.error(`agent cache miss in --cached-only mode (${tag}, key ${key}).`);
          process.exit(1);
        }
        const callStarted = Date.now();
        const response = await getClient().messages.create(request);
        const elapsedMs = Date.now() - callStarted;
        onElapsed(elapsedMs);
        noteUsage(cost, request.model, response.usage);
        const stored = {
          id: response.id,
          type: response.type,
          role: response.role,
          model: response.model,
          stop_reason: response.stop_reason,
          stop_sequence: response.stop_sequence,
          content: response.content,
          usage: response.usage,
        };
        await cachePut(key, { response: stored, elapsedMs });
        return stored;
      },
    },
  };
}
