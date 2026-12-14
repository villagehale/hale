import { describe, expect, it } from 'vitest';
import { bubblesWithin } from './within-limit';

describe('bubblesWithin', () => {
  it('does not break a program name on a hyphen or a colon', () => {
    const swim =
      'Adapted Ultra Swim - Beginner is Mondays at the community centre for the youngest group this term.';
    const clinic =
      'Clinic: Soccer is Wednesdays at the same community centre for the youngest group this term.';
    expect(swim.length).toBeGreaterThan(80);
    expect(clinic.length).toBeGreaterThan(80);
    const swimBubbles = bubblesWithin(swim, 80).split('\n\n');
    const clinicBubbles = bubblesWithin(clinic, 80).split('\n\n');
    expect(swimBubbles.join(' ')).toBe(swim);
    expect(clinicBubbles.join(' ')).toBe(clinic);
    expect(swimBubbles.some((bubble) => bubble.includes('Adapted Ultra Swim - Beginner'))).toBe(
      true,
    );
    expect(clinicBubbles.some((bubble) => bubble.includes('Clinic: Soccer'))).toBe(true);
    for (const bubble of swimBubbles) {
      expect(bubble.endsWith('Swim -')).toBe(false);
      expect(bubble.startsWith('Beginner')).toBe(false);
    }
    for (const bubble of clinicBubbles) {
      expect(bubble).not.toBe('Clinic:');
      expect(bubble.startsWith('Soccer')).toBe(false);
    }
  });
});
