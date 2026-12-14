import type { z } from 'zod';
import { acceptDobReading, type signupDobReadSchema } from './dob-reader';

/**
 * A full birth date the parent volunteered, after the reader and the code checks.
 *
 * The reader (`signup-dob-read`) decides whether the date is this child's birth.
 * Code only keeps a real date in the past, inside childhood, that the parent's
 * own words carry. A party, a class, or someone else's date is the reader's to
 * refuse; this function does not look for birth words.
 */

const CHILDHOOD_YEARS = 30;

type DobReading = z.infer<typeof signupDobReadSchema>;

export function volunteeredBirthDate(
  raw: DobReading | null,
  text: string,
  now: Date,
): string | null {
  if (!raw) return null;
  const date = acceptDobReading(raw, text, now);
  if (!date) return null;
  const year = Number(date.slice(0, 4));
  if (year < now.getUTCFullYear() - CHILDHOOD_YEARS) return null;
  return date;
}
