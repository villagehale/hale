import type { AgentClient } from '@hale/agent';
import { isEnabled } from '@hale/flags';
import { modelConfigured } from '~/lib/pipeline/client';

/**
 * An injected client wins, including an explicit null. Undefined means the
 * production voice client, and only when a key is present — otherwise null,
 * and the caller holds the send.
 */
export async function resolveReplyClient(
  passed: AgentClient | null | undefined,
): Promise<AgentClient | null> {
  if (passed !== undefined) return passed;
  if (!modelConfigured() || !isEnabled('voice')) return null;
  const { voiceClient } = await import('~/lib/loop/voice/compose');
  return voiceClient();
}
