import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { taskClassForStage } from '~/lib/pipeline/client';

/**
 * Live intake used one cached client at stage triage, which maps to
 * background_classify_extract. Parent-facing onboarding replies have to use
 * parent_reply, the same class the recovery sweep already uses.
 */
describe('live onboarding reply route', () => {
  it('maps onboarding to parent_reply and triage to background_classify_extract', () => {
    expect(taskClassForStage('onboarding')).toBe('parent_reply');
    expect(taskClassForStage('triage')).toBe('background_classify_extract');
  });

  it('builds live parent-facing replies on the onboarding stage', () => {
    const src = readFileSync(new URL('./inbound-deps.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/export function intakeTriageClient[\s\S]*?stage: 'triage'/);
    expect(src).toMatch(/export function intakeReplyClient[\s\S]*?stage: 'onboarding'/);
    expect(src).toContain('extractor: createIntakeExtractor(triage)');
    expect(src).toContain('intentReader: createReplyIntentReader(triage)');
    expect(src).toContain('friendVoice: createFriendVoiceComposer(reply)');
    expect(src).toContain('answerComposer: createIntakeAnswerComposer(\n      reply,');
    expect(src).toContain('saidLine: createSaidLineWriter(reply)');
    expect(src).toContain('rememberFamilyFactsTurn');
    expect(src).toContain('memoryExtractClient()');
  });
});
