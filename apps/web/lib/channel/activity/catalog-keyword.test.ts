import { describe, expect, it } from 'vitest';
import {
  acceptCatalogKeywords,
  acceptCatalogWindow,
  acceptFindExcludes,
  windowDaysConstraint,
  windowIsWeekendDropIn,
  whenFitsWindow,
  windowMonths,
  windowWeekdayName,
} from './catalog-keyword';

describe('acceptFindExcludes', () => {
  it('keeps a declined class name that carries a digit', () => {
    expect(acceptFindExcludes(['Guardian Swim 1'])).toEqual(['Guardian Swim 1']);
    expect(acceptCatalogKeywords(['Guardian Swim 1'])).toEqual([]);
  });

  it('still drops a question and a URL', () => {
    expect(acceptFindExcludes(['not that one?', 'https://example.com/class'])).toEqual([]);
  });
});

describe('acceptCatalogWindow', () => {
  it('keeps a weekday, a month, or a season the model set', () => {
    expect(acceptCatalogWindow('Sunday')).toBe('sunday');
    expect(acceptCatalogWindow('July')).toBe('july');
    expect(acceptCatalogWindow('summer')).toBe('summer');
    expect(acceptCatalogWindow('weekend')).toBe('weekend');
  });

  it('drops a question, a digit, and an empty field', () => {
    expect(acceptCatalogWindow('july?')).toBeNull();
    expect(acceptCatalogWindow('july 2027')).toBeNull();
    expect(acceptCatalogWindow('')).toBeNull();
  });

  it('reads the window as a weekend, a weekday, or months', () => {
    expect(windowIsWeekendDropIn('sunday')).toBe(true);
    expect(windowWeekdayName('sunday')).toBe('sunday');
    expect(windowDaysConstraint('tuesday')).toBe('weekday');
    expect(windowMonths('july')).toEqual([7]);
    expect(windowMonths('summer')).toEqual([6, 7, 8]);
  });

  it('keeps a July line and drops a December line when the window is July', () => {
    expect(whenFitsWindow('Outdoor Summer Day Camp starting July 5', 'july')).toBe(true);
    expect(whenFitsWindow('June 28 to August 27', 'july')).toBe(true);
    expect(whenFitsWindow('Winter STEM Camp Dec 21-24', 'july')).toBe(false);
    expect(whenFitsWindow(null, 'july')).toBe(true);
    expect(whenFitsWindow('Saturdays 10:00 AM', 'sunday')).toBe(false);
    expect(whenFitsWindow('Sundays 10:00 AM', 'sunday')).toBe(true);
  });
});
