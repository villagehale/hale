import { describe, expect, it } from 'vitest';
import { firstPassHybridEnabled } from './flag';

describe('firstPassHybridEnabled', () => {
  it('is off unless the env is exactly true', () => {
    expect(firstPassHybridEnabled({})).toBe(false);
    expect(firstPassHybridEnabled({ FIRST_PASS_HYBRID_ENABLED: 'true\n' })).toBe(false);
    expect(firstPassHybridEnabled({ FIRST_PASS_HYBRID_ENABLED: 'TRUE' })).toBe(false);
    expect(firstPassHybridEnabled({ FIRST_PASS_HYBRID_ENABLED: '1' })).toBe(false);
    expect(firstPassHybridEnabled({ FIRST_PASS_HYBRID_ENABLED: 'true' })).toBe(true);
  });
});
