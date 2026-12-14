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

  it('does not break inside a clock time or a time range', () => {
    const range =
      'Drop-in gym is today from 4:15 PM - 4:45 PM at the community centre for the youngest group this term.';
    expect(range.length).toBeGreaterThan(80);
    const bubbles = bubblesWithin(range, 80).split('\n\n');
    expect(bubbles.join(' ')).toBe(range);
    expect(bubbles.some((bubble) => bubble.includes('4:15 PM - 4:45 PM'))).toBe(true);
    for (const bubble of bubbles) {
      expect(bubble.endsWith('4:15 PM -')).toBe(false);
      expect(bubble.endsWith('4:15')).toBe(false);
      expect(bubble.startsWith('PM')).toBe(false);
      expect(bubble.startsWith('4:45')).toBe(false);
    }
  });
});
