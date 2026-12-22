import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * A neighbourhood or part of a city, read by the model. Code does not keep a
 * word list of areas. A missing client, a missing skill, or a failed read is
 * null: the place stays unknown and the walk asks (rule #11, fail closed).
 */

export interface AreaPlaceReading {
  city: string;
  area: string | null;
  region: string | null;
  country: 'CA' | 'US' | null;
}

export type AreaPlaceReader = (text: string) => Promise<AreaPlaceReading | null>;

const MAX_TEXT_CHARS = 1600;
const MAX_TOKENS = 256;
const TOOL = 'area_place';

const schema = z.object({
  city: z.string().nullable(),
  area: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  country: z.enum(['CA', 'US']).nullable().optional(),
});

const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    city: { type: ['string', 'null'] },
    area: { type: ['string', 'null'] },
    region: { type: ['string', 'null'] },
    country: { type: ['string', 'null'], enum: ['CA', 'US', null] },
  },
  required: ['city'],
} as const;

function message(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'area place: unreadable');
  return null;
}

export function toAreaPlaceReading(raw: {
  city?: unknown;
  area?: unknown;
  region?: unknown;
  country?: unknown;
}): AreaPlaceReading | null {
  if (typeof raw.city !== 'string') return null;
  const city = raw.city.replace(/\s+/g, ' ').trim();
  if (!city) return null;
  const area = typeof raw.area === 'string' && raw.area.trim() ? raw.area.trim() : null;
  const region = typeof raw.region === 'string' && raw.region.trim() ? raw.region.trim() : null;
  const country = raw.country === 'CA' || raw.country === 'US' ? raw.country : null;
  return { city, area, region, country };
}

export function createAreaPlaceReader(client: () => AgentClient): AreaPlaceReader {
  return async (text) => {
    const bounded = text.slice(0, MAX_TEXT_CHARS);
    if (!bounded.trim()) return null;
    let resolved: AgentClient;
    try {
      resolved = client();
    } catch (err) {
      return unreadable('client_unavailable', message(err));
    }
    let skill: Awaited<ReturnType<typeof loadCronSkill>>;
    try {
      skill = await loadCronSkill('onboarding-area-place');
    } catch (err) {
      return unreadable('skill_unavailable', message(err));
    }
    try {
      const { value } = await forceToolJson({
        client: resolved,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        userMessage: JSON.stringify({ text: bounded }),
        toolName: TOOL,
        toolDescription: 'Read which city a named area is in.',
        inputJsonSchema: TOOL_SCHEMA,
        schema,
        maxTokens: MAX_TOKENS,
      });
      return toAreaPlaceReading(value);
    } catch (err) {
      return unreadable('model_failed', message(err));
    }
  };
}
