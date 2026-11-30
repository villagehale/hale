import { describe, expect, it } from 'vitest';
import { haleMask } from './mask';

/**
 * The shared Langfuse mask is the hard-rule-#1 backstop: teen raw content + contact
 * PII must NEVER reach a trace, while non-teen content and a child's first name/DOB
 * MAY (HIPAA-grade). Assertions derive from rule #1, not from the code's output.
 */

describe('haleMask — rule #1 redaction', () => {
  it("redacts a 13+ child's raw content when the payload is teen-flagged", () => {
    const data = JSON.stringify({
      teen_content: true,
      event_type: 'school_communication',
      raw_content: "mom I'm staying late at Jordan's after the dance, back by 11",
    });

    const out = haleMask({ data });

    expect(out).not.toContain('staying late');
    expect(out).not.toContain('Jordan');
    expect(out).toContain('[REDACTED_TEEN_CONTENT]');
    // Category is kept so the trace stays diagnosable.
    expect(out).toContain('school_communication');
  });

  it('redacts nested teen content (signal wrapped one level down)', () => {
    const data = JSON.stringify({
      signal: { source: 'sms', raw_content: 'private teen message body' },
      family_context_slice: { teen_content: true },
    });

    const out = haleMask({ data });

    expect(out).not.toContain('private teen message body');
    expect(out).toContain('[REDACTED_TEEN_CONTENT]');
  });

  it('redacts email, phone, Canadian postal code, and street address unconditionally', () => {
    const data = JSON.stringify({
      note: 'reach me at jane.doe@example.com or 416-555-0199, 55 King Street, M5V 2T6',
    });

    const out = haleMask({ data });

    expect(out).not.toContain('jane.doe@example.com');
    expect(out).not.toContain('416-555-0199');
    expect(out).not.toContain('M5V 2T6');
    expect(out).not.toContain('55 King Street');
    expect(out).toContain('[REDACTED_EMAIL]');
    expect(out).toContain('[REDACTED_PHONE]');
    expect(out).toContain('[REDACTED_POSTAL]');
    expect(out).toContain('[REDACTED_ADDRESS]');
  });

  // Visa's and Amex's published test numbers: nobody's card.
  it.each([
    ['plain', '4242424242424242'],
    ['grouped', '4242 4242 4242 4242'],
    ['with hyphens', '3782-822463-10005'],
    [
      'in full-width digits',
      '\uff14\uff12\uff14\uff12 \uff14\uff12\uff14\uff12 \uff14\uff12\uff14\uff12 \uff14\uff12\uff14\uff12',
    ],
    [
      'in Arabic-Indic digits',
      '\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662\u0664\u0662',
    ],
  ])('takes out a card number %s, in a field, a key and prose', (_how, card) => {
    const payloads = [
      JSON.stringify({ messages: [{ role: 'user', content: `use ${card} for swim` }] }),
      JSON.stringify({ [card]: 'saved' }),
      `the card is ${card}, exp 04/29`,
    ];

    for (const data of payloads) {
      const out = haleMask({ data });
      expect(out).not.toContain(card);
      expect(out).toContain('[REDACTED_CARD]');
    }
  });

  it('takes out the whole of a card whose groups look like a phone', () => {
    const out = haleMask({ data: 'the card is 424242 424 242 4242' });

    expect(out).toBe('the card is [REDACTED_CARD]');
  });

  it.each([
    ['in a field', '{"card":4242424242424242}', '{"card":"[REDACTED_CARD]"}'],
    ['alone', '4242424242424242', '"[REDACTED_CARD]"'],
    [
      'with more digits than a number holds',
      '{"card":4000000000000000006}',
      '{"card":"[REDACTED_CARD]"}',
    ],
  ])('takes out a card number that is a JSON number, %s', (_where, data, left) => {
    expect(haleMask({ data })).toBe(left);
  });

  it.each([
    ['whose local part is a card number', 'write to 4242424242424242@example.com please'],
    ['straight after a card number', 'write to 4242 4242 4242 4242@example.com please'],
  ])('takes out the whole of an address %s', (_how, data) => {
    expect(haleMask({ data })).toBe('write to [REDACTED_EMAIL] please');
  });

  it('keeps an order number, a UUID, a time and a fraction', () => {
    const payload = {
      order: '9999999999999995',
      id: '550e8400-e29b-41d4-a716-446655440000',
      at: 1796057502363,
      score: 0.4242424242424242,
      seconds: 4.242424242424242,
    };

    expect(haleMask({ data: JSON.stringify(payload) })).toBe(JSON.stringify(payload));
  });

  it('scrubs PII from non-JSON prose (an answer string)', () => {
    const out = haleMask({ data: 'Call the clinic at (514) 555-0123 to book.' });

    expect(out).not.toContain('555-0123');
    expect(out).toContain('[REDACTED_PHONE]');
  });

  it('redacts a bare 10-digit phone number with no separators', () => {
    const out = haleMask({ data: 'reach the office at 4165550199 anytime' });

    expect(out).not.toContain('4165550199');
    expect(out).toContain('[REDACTED_PHONE]');
  });

  it('does NOT redact a child DOB or a short order number as a phone (no false positive)', () => {
    const out = haleMask({ data: JSON.stringify({ dob: '2024-03-15', order: '#1234567' }) });

    expect(out).toContain('2024-03-15');
    expect(out).toContain('1234567');
    expect(out).not.toContain('[REDACTED_PHONE]');
  });

  it('keeps non-teen content and a child first name + DOB (HIPAA-grade, not masked)', () => {
    const data = JSON.stringify({
      teen_content: false,
      child: { name: 'Mia', dob: '2024-03-15' },
      raw_content: 'Mia has her 6-month vaccine appointment Tuesday',
    });

    const out = haleMask({ data });

    expect(out).toContain('Mia');
    expect(out).toContain('2024-03-15');
    expect(out).toContain('6-month vaccine appointment');
    expect(out).not.toContain('[REDACTED_TEEN_CONTENT]');
  });

  it('never throws and always returns a string for odd input', () => {
    expect(typeof haleMask({ data: undefined })).toBe('string');
    expect(typeof haleMask({ data: 42 })).toBe('string');
    expect(typeof haleMask({ data: { a: 1 } })).toBe('string');
  });
});
