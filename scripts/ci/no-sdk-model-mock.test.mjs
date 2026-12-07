import { describe, expect, it } from 'vitest';
import { anthropicSdkMockHits, mocksAnthropicSdk } from './no-sdk-model-mock.mjs';

describe('Anthropic SDK mock ban', () => {
  it('flags a vitest or jest mock of the SDK and ignores a type import', () => {
    expect(mocksAnthropicSdk("vi.mock('@anthropic-ai/sdk', () => ({ default: {} }))")).toBe(true);
    expect(mocksAnthropicSdk('jest.mock("@anthropic-ai/bedrock-sdk", () => ({}))')).toBe(true);
    expect(mocksAnthropicSdk("import type Anthropic from '@anthropic-ai/sdk';")).toBe(false);
    expect(mocksAnthropicSdk("vi.mock('../agents/reviewer.js', () => ({ runReviewer }))")).toBe(
      false,
    );
  });

  it('is absent from the tree', () => {
    const hits = anthropicSdkMockHits();
    expect(
      hits,
      `Do not vi.mock the Anthropic SDK. Replay a cached recording, or fake a client port.\n${hits.join('\n')}`,
    ).toEqual([]);
  });
});
