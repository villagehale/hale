import { readFileSync } from 'node:fs';
import { pickLane } from '@hale/agent';
import type { Database } from '@hale/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearForProvider } from '~/lib/pipeline/provider-clearance';
import { FIRST_PASS_GEMINI_MODEL } from './first-pass-gemini';
import { firstPassHybridEnabled } from './flag';
import { hybridPassPredicate, runFirstPass, withDeadline, writeFirstPassDecisions } from './hybrid';
import type { KidRelevanceItem, KidSkillInput } from './skill-contract';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env.FIRST_PASS_HYBRID_ENABLED = undefined;
});

const item = (title: string, source: KidRelevanceItem['source'] = 'gmail'): KidRelevanceItem => ({
  ref: 'a',
  source,
  integrationId: null,
  itemKey: 'key-a',
  title,
  startsAt: null,
  place: null,
  sender: null,
});

describe('withDeadline', () => {
  it('returns work that finishes inside the deadline', async () => {
    await expect(withDeadline(Promise.resolve('ok'), 2_000)).resolves.toBe('ok');
  });

  it('rejects when the work outlasts the deadline', async () => {
    vi.useFakeTimers();
    const pending = withDeadline(new Promise(() => {}), 2_000);
    const expectation = expect(pending).rejects.toThrow(/timed out after 2000ms/);
    await vi.advanceTimersByTimeAsync(2_000);
    await expectation;
  });
});

describe('hybridPassPredicate', () => {
  const gmail = item('Wren swim');
  const bare = item('Registration confirmed');
  const group = item('Wren soccer', 'group');

  it('stays off the hybrid pass, and does not ask clearance, when the flag is off', async () => {
    expect(firstPassHybridEnabled()).toBe(false);
    const clear = vi.fn();
    const pass = await hybridPassPredicate([gmail, bare], clear);
    expect(pass(gmail)).toBe(false);
    expect(pass(bare)).toBe(false);
    expect(clear).not.toHaveBeenCalled();
  });

  it('stays off the pass when clearance refuses, and takes a google item only when it allows', async () => {
    vi.stubEnv('FIRST_PASS_HYBRID_ENABLED', 'true');
    const refused = vi.fn(async () => ({ refused: 'google_derived_input' as const }));
    const blocked = await hybridPassPredicate([gmail, bare, group], refused);
    expect(blocked(gmail)).toBe(false);
    expect(blocked(bare)).toBe(false);
    expect(blocked(group)).toBe(false);
    expect(refused).toHaveBeenCalledOnce();

    const allowed = vi.fn((stage: string, provider: string) =>
      clearForProvider({ kind: 'parent_text' }, provider, stage),
    );
    const open = await hybridPassPredicate([gmail, group], allowed);
    expect(open(gmail)).toBe(true);
    expect(open(group)).toBe(false);
  });
});

describe('the first-pass path', () => {
  it('has no word-list regex and no keyword verdict', () => {
    const wordList = /\\{1,2}b\((?:\?:)?[A-Za-z]{2,}(?:\|[A-Za-z]{2,})+\)\\{1,2}b/;
    for (const name of ['hybrid.ts', 'flag.ts', 'judge.ts', 'first-pass-gemini.ts']) {
      const source = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
      expect(source, name).not.toMatch(wordList);
      expect(source, name).not.toMatch(/knownUnsafe|rule:known-unsafe|denylist/);
    }
  });
});

describe('runFirstPass request', () => {
  it('sends the skill and the item text, and no body, through Gemini', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'AQ.test-no-network');
    const bodies: unknown[] = [];
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        urls.push(String(url));
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          candidates: [
            {
              content: { parts: [{ text: '{"choice":"adult","confidence":0.91}' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 },
        });
      }),
    );
    const swim = item('Wren platypus practice');
    const result = await runFirstPass({
      items: [{ ref: 'i0', item: swim }],
      instructions: 'Which items are about the kids',
      lane: pickLane('screen'),
      children: [{ id: 'wren', name: 'Wren', dateOfBirth: '2024-09-01' }],
      notMineHints: [],
      now: new Date('2026-10-11T15:00:00.000Z'),
      currentModel: 'claude-haiku-5-5',
      clear: (stage, provider) => clearForProvider({ kind: 'parent_text' }, provider, stage),
      callCurrent: async () => {
        throw new Error('current judge should not run');
      },
    });
    expect(result.kind).toBe('answered');
    expect(urls[0]).toContain(FIRST_PASS_GEMINI_MODEL);
    expect(urls[0]).toContain('generativelanguage.googleapis.com');
    const body = bodies[0] as {
      systemInstruction?: { parts?: { text?: string }[] };
      contents?: { parts?: { text?: string }[] }[];
    };
    const system = body.systemInstruction?.parts?.map((part) => part.text ?? '').join('\n') ?? '';
    expect(system).toContain('Which items are about the kids');
    const state = JSON.parse(body.contents?.[0]?.parts?.[0]?.text ?? '{}') as KidSkillInput;
    expect(state.items[0]?.text).toBe('Wren platypus practice');
    const keys: string[] = [];
    const walk = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        keys.push(key);
        walk(child);
      }
    };
    walk(state);
    expect(keys).not.toEqual(expect.arrayContaining(['body', 'snippet', 'html', 'payload']));
    if (result.kind === 'answered') {
      expect(result.models.get('i0')).toBe(FIRST_PASS_GEMINI_MODEL);
    }
  });
});

describe('writeFirstPassDecisions', () => {
  it('names an unwritten row and leaves the subject out of the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const database = {
      insert: () => ({
        values: () => Promise.reject(new Error('sql Registration confirmed')),
      }),
    } as unknown as Database;
    await writeFirstPassDecisions(database, [
      {
        familyId: 'family',
        verdictId: null,
        source: 'gmail',
        itemKey: 'message-1',
        label: 'unsure',
        model: 'typesafe-ai/jev',
        confidenceMillis: 1000,
        escalated: false,
        latencyMs: 0,
        decidedAt: new Date('2026-10-11T15:00:00.000Z'),
      },
    ]);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('decision_log_unwritten');
    expect(logged).not.toContain('Registration confirmed');
  });
});
