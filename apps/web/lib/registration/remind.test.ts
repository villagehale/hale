import { describe, expect, it } from 'vitest';
import { asksRegistrationReminder } from './remind';

describe('asksRegistrationReminder', () => {
  it('hears the phrases a parent uses to ask for the opening morning', () => {
    expect(asksRegistrationReminder('can you remind me before it opens?')).toBe(true);
    expect(asksRegistrationReminder('yes please text me that morning so I do not miss it')).toBe(
      true,
    );
    expect(asksRegistrationReminder('remind me when registration opens')).toBe(true);
    expect(asksRegistrationReminder('ping me when it opens')).toBe(true);
  });

  it('leaves a clock reminder that is not about registration alone', () => {
    expect(asksRegistrationReminder('remind me Thursday at 4 to grab Maya')).toBe(false);
    expect(asksRegistrationReminder('when does winter swim registration open?')).toBe(false);
  });
});
