import { describe, expect, it } from 'vitest';
import {
  SOURCE_CODE_STORAGE_KEY,
  type SessionLike,
  readFirstTouchSourceCode,
  sourceCodeFromSearch,
} from './source-code';

/**
 * Expected values are derived from the attribution rule, not from the implementation:
 * the code that EARNED the visit is the one the eventual text is credited to, and
 * nothing that fails the venue-code shape may become an analytics property (rule #1).
 */

function fakeStorage(initial: Record<string, string> = {}): SessionLike & {
  readonly store: Record<string, string>;
} {
  const store: Record<string, string> = { ...initial };
  return {
    store,
    getItem: (key) => store[key] ?? null,
    setItem: (key, value) => {
      store[key] = value;
    },
  };
}

describe('readFirstTouchSourceCode', () => {
  it('reads the tag off the landing URL and remembers it for the session', () => {
    const storage = fakeStorage();
    expect(readFirstTouchSourceCode('?s=earlyon-richmondhill', storage)).toBe(
      'earlyon-richmondhill',
    );
    expect(storage.store[SOURCE_CODE_STORAGE_KEY]).toBe('earlyon-richmondhill');
  });

  it('credits the card that earned the visit, not the page the CTA was tapped on', () => {
    // The parent lands tagged, then browses to an untagged page and texts from there.
    const storage = fakeStorage();
    readFirstTouchSourceCode('?s=swim-loyalfitness', storage);
    expect(readFirstTouchSourceCode('', storage)).toBe('swim-loyalfitness');
  });

  it('does not let a later tag overwrite the first touch', () => {
    const storage = fakeStorage({ [SOURCE_CODE_STORAGE_KEY]: 'earlyon-richmondhill' });
    expect(readFirstTouchSourceCode('?s=daycare-brightpath-milton', storage)).toBe(
      'earlyon-richmondhill',
    );
    expect(storage.store[SOURCE_CODE_STORAGE_KEY]).toBe('earlyon-richmondhill');
  });

  it('is null on an untagged visit with nothing remembered', () => {
    expect(readFirstTouchSourceCode('?utm_campaign=spring', fakeStorage())).toBeNull();
  });

  it('drops a tag that is not a venue code, and never stores it', () => {
    const storage = fakeStorage();
    expect(readFirstTouchSourceCode('?s=sam%40example.com', storage)).toBeNull();
    expect(storage.store[SOURCE_CODE_STORAGE_KEY]).toBeUndefined();
  });

  it('re-validates what it reads back — a poisoned storage key is not attribution', () => {
    const storage = fakeStorage({ [SOURCE_CODE_STORAGE_KEY]: '+1 647 555 1234' });
    expect(readFirstTouchSourceCode('?s=swim-loyalfitness', storage)).toBe('swim-loyalfitness');
  });

  it('keeps a co-parent join tag for the text door', () => {
    const join = `join-${'ab'.repeat(16)}`;
    const storage = fakeStorage();
    expect(readFirstTouchSourceCode(`?s=${join}`, storage)).toBe(join);
    expect(storage.store[SOURCE_CODE_STORAGE_KEY]).toBe(join);
  });

  it('still attributes the tagged page when sessionStorage is unavailable', () => {
    // Safari private mode: reading `sessionStorage` throws, so the provider hands null.
    expect(readFirstTouchSourceCode('?s=earlyon-richmondhill', null)).toBe('earlyon-richmondhill');
    expect(readFirstTouchSourceCode('', null)).toBeNull();
  });
});

describe('poster QR params (?src= with utm_campaign fallback)', () => {
  it('reads ?src= when ?s= is absent', () => {
    expect(sourceCodeFromSearch('?src=poster-oakville&utm_source=poster&utm_medium=qr')).toBe(
      'poster-oakville',
    );
  });
  it('prefers ?s= over ?src=, and falls back to utm_campaign on poster links only', () => {
    expect(sourceCodeFromSearch('?s=earlyon-richmondhill&src=poster-oakville')).toBe(
      'earlyon-richmondhill',
    );
    expect(sourceCodeFromSearch('?utm_source=poster&utm_campaign=poster-oakville')).toBe(
      'poster-oakville',
    );
    // An ad campaign is not a card.
    expect(sourceCodeFromSearch('?utm_source=google&utm_campaign=spring')).toBeNull();
  });
  it('reads ?code= after s and src, and folds a shouted code', () => {
    expect(sourceCodeFromSearch('?s=CR02')).toBe('cr02');
    expect(sourceCodeFromSearch('?code=eemf')).toBe('eemf');
    expect(sourceCodeFromSearch('?code=nicole')).toBe('nicole');
    expect(sourceCodeFromSearch('?code=familyfun')).toBe('familyfun');
    expect(sourceCodeFromSearch('?code=CR02')).toBe('cr02');
    expect(sourceCodeFromSearch('?s=eemf&code=nicole')).toBe('eemf');
    expect(sourceCodeFromSearch('?src=poster-oakville&code=eemf')).toBe('poster-oakville');
  });
  it('does not store a short authorization code from ?code= as a first touch', () => {
    const github = 'a1b2c3d4e5f6g7h8i9j0';
    const cognito = 'a1b2c3d4e5f6'.repeat(3);
    expect(github).toHaveLength(20);
    expect(cognito).toHaveLength(36);
    for (const code of [github, cognito, 'constructor', '__proto__']) {
      const storage = fakeStorage();
      expect(readFirstTouchSourceCode(`?code=${code}`, storage)).toBeNull();
      expect(storage.store[SOURCE_CODE_STORAGE_KEY]).toBeUndefined();
      expect(sourceCodeFromSearch(`?code=${code}`)).toBeNull();
    }
    expect(sourceCodeFromSearch('?code=earlyon-richmondhill')).toBeNull();
  });
  it('drops an invalid value rather than sending it', () => {
    expect(sourceCodeFromSearch('?src=Maya%20Smith')).toBeNull();
  });
});
