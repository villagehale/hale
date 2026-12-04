import { describe, expect, it } from 'vitest';
import { katBarFailures } from './kat-bar.mjs';

const short = 'Saturday swim fits Mina.';
const mid = 'x'.repeat(100);

describe('kat bar', () => {
  it('passes when four of five bubbles are one line and none is over two', () => {
    expect(katBarFailures({ bubbles: [short, short, short, short, mid] })).toEqual([]);
  });

  it('fails when fewer than 80% are one line', () => {
    const failures = katBarFailures({ bubbles: [short, short, short, mid, mid] });
    expect(failures).toEqual([
      '3 of 5 bubbles are 80 characters or under (60%); at least 80% have to be',
    ]);
  });

  it('fails a bubble over 160 and does not count a page', () => {
    const page = `https://example.test/${'a'.repeat(180)}`;
    expect(katBarFailures({ bubbles: [page, short] })).toEqual([]);
    expect(katBarFailures({ bubbles: ['x'.repeat(161)] })).toEqual([
      'a bubble is 161 characters; none may be over 160',
      '0 of 1 bubbles are 80 characters or under (0%); at least 80% have to be',
    ]);
  });

  it('allows one question in a bubble and rejects two', () => {
    expect(katBarFailures({ bubbles: ['Want Saturday?'] })).toEqual([]);
    expect(katBarFailures({ bubbles: ['Want Saturday? Or Sunday?'] })).toContain(
      'a bubble has 2 questions; at most one',
    );
  });

  it('rejects the same question after a no, and allows a different one', () => {
    const thread = [{ role: 'assistant', content: 'Want me to connect Gmail?' }];
    expect(
      katBarFailures({
        bubbles: ['Want me to connect Gmail?'],
        thread,
        parentText: 'no thanks',
      }),
    ).toContain('asks again after a no: want me to connect gmail');
    expect(
      katBarFailures({
        bubbles: ['Saturday swim fits Mina.'],
        thread,
        parentText: 'no thanks',
      }),
    ).toEqual([]);
    expect(
      katBarFailures({
        bubbles: ['Want me to connect Gmail?'],
        thread,
        parentText: 'no problem, Saturday works',
      }),
    ).toEqual([]);
  });

  it('rejects a fixed string and nothing that merely shares a prefix', () => {
    expect(katBarFailures({ bubbles: ['Next up, calendar: swim on Saturday.'] })).toContain(
      'fixed string: Next up',
    );
    expect(katBarFailures({ bubbles: ['The next update is Saturday swim.'] })).toEqual([]);
    expect(
      katBarFailures({
        bubbles: ["Something on my end broke and I couldn't finish that, so nothing was changed."],
      }),
    ).toContain('fixed string: Something on my end broke');
  });
});
