import { describe, expect, it } from 'vitest';
import { knownUnsafeKidMiss } from './unsafe-miss';

function item(title: string, sender: string | null = null, place: string | null = null) {
  return { title, sender, place };
}

describe('knownUnsafeKidMiss', () => {
  it('matches the bare titles and the promo and due-prompt misses', () => {
    expect(knownUnsafeKidMiss(item('Registration confirmed'))?.kind).toBe('bare_registration');
    expect(knownUnsafeKidMiss(item('  Registration confirmed! '))?.kind).toBe('bare_registration');
    expect(knownUnsafeKidMiss(item('Waitlist spot'))?.kind).toBe('bare_waitlist');
    expect(knownUnsafeKidMiss(item('Kids eat free'))?.kind).toBe('kids_eat_free');
    expect(knownUnsafeKidMiss(item('Children eat free on Tuesdays'))?.kind).toBe('kids_eat_free');
    expect(knownUnsafeKidMiss(item('Tuesday special', 'Kids eat free'))?.kind).toBe(
      'kids_eat_free',
    );
    expect(knownUnsafeKidMiss(item('Gap Kids sale'))?.kind).toBe('kids_retail_promo');
    expect(knownUnsafeKidMiss(item("Carter's 40% off"))?.kind).toBe('kids_retail_promo');
    expect(knownUnsafeKidMiss(item('Old Navy clearance'))?.kind).toBe('kids_retail_promo');
    expect(knownUnsafeKidMiss(item("The Children's Place: shop now"))?.kind).toBe(
      'kids_retail_promo',
    );
    expect(knownUnsafeKidMiss(item('Hanna Andersson new arrivals'))?.kind).toBe(
      'kids_retail_promo',
    );
    expect(knownUnsafeKidMiss(item('Kids clothing coupon'))?.kind).toBe('kids_retail_promo');
    expect(knownUnsafeKidMiss(item('Time for vaccines, please book'))?.kind).toBe('due_prompt');
    expect(knownUnsafeKidMiss(item('Flu shot due'))?.kind).toBe('due_prompt');
    expect(knownUnsafeKidMiss(item('Book your checkup'))?.kind).toBe('due_prompt');
  });

  it('leaves real registrations, booked checkups, shipments and non-retail sales', () => {
    expect(knownUnsafeKidMiss(item('Registration confirmed: Preschool Swim Level 1'))).toBeNull();
    expect(knownUnsafeKidMiss(item('Waitlist spot for toddler swim'))).toBeNull();
    expect(knownUnsafeKidMiss(item("Wren's 18-month checkup"))).toBeNull();
    expect(knownUnsafeKidMiss(item("Time for Wren's checkup"))).toBeNull();
    expect(knownUnsafeKidMiss(item('Order shipped', "Carter's"))).toBeNull();
    expect(knownUnsafeKidMiss(item('soccer camp 20% off'))).toBeNull();
    expect(knownUnsafeKidMiss(item('Dinner', null, 'Kids Eat Free Cafe'))).toBeNull();
    expect(knownUnsafeKidMiss(item('Lunch', null, 'Vaccine Clinic'))).toBeNull();
    expect(knownUnsafeKidMiss(item('Wren swim'))).toBeNull();
  });

  it('still matches a bare title when a sender is set', () => {
    expect(knownUnsafeKidMiss(item('Registration confirmed', 'preschool@pool.com'))?.kind).toBe(
      'bare_registration',
    );
  });
});
