import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  liftedUrlSendKey,
  splitUrlBubbles,
  urlOwnBubbleBodies,
  urlOwnBubbleEnabled,
  urlOwnBubbles,
} from './url-own-bubble';

const SENTENCE =
  "I hit an unexpected field on the form for Ada's Gymnastics - Beginner registration, so I stopped and nothing was charged. You can finish registering at the link.";
const PAGE = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('urlOwnBubbles', () => {
  it('puts a registration URL joined by a line break in its own bubble, and keeps the sentence', () => {
    expect(urlOwnBubbles(`${SENTENCE}\n${PAGE}`)).toEqual([SENTENCE, PAGE]);
  });

  it('leaves a text with no URL unchanged, line breaks included', () => {
    const body = 'Swim is Saturday.\nBring a towel.';
    expect(urlOwnBubbles(body)).toEqual([body]);
  });

  it('keeps a URL that is already its own bubble', () => {
    expect(urlOwnBubbles(PAGE)).toEqual([PAGE]);
  });

  it('lifts a URL out of the sentence that carries it, in reading order', () => {
    expect(urlOwnBubbles(`See ${PAGE} for Sunday.`)).toEqual(['See for Sunday.', PAGE]);
  });

  it('gives each URL its own bubble, in the order they were read', () => {
    const other = 'https://register.example-rec.test/b';
    expect(urlOwnBubbles(`First ${PAGE}\nThen ${other}`)).toEqual(['First', PAGE, 'Then', other]);
  });

  it('keeps the other lines of a URL-bearing text together', () => {
    expect(urlOwnBubbles(`Swim is Saturday.\nBring a towel.\n${PAGE}`)).toEqual([
      'Swim is Saturday.\nBring a towel.',
      PAGE,
    ]);
  });

  it('keeps reading order when a line follows the URL', () => {
    expect(urlOwnBubbles(`See ${PAGE}\nReply STOP to opt out.`)).toEqual([
      'See',
      PAGE,
      'Reply STOP to opt out.',
    ]);
  });

  it('does not emit a bubble that is only the punctuation left beside a URL', () => {
    expect(urlOwnBubbles(`${PAGE}.`)).toEqual([PAGE]);
  });
});

describe('urlOwnBubbleEnabled', () => {
  it('is off unless the env is exactly true', () => {
    expect(urlOwnBubbleEnabled({})).toBe(false);
    expect(urlOwnBubbleEnabled({ URL_OWN_BUBBLE_ENABLED: 'TRUE' })).toBe(false);
    expect(urlOwnBubbleEnabled({ URL_OWN_BUBBLE_ENABLED: 'true\n' })).toBe(false);
    expect(urlOwnBubbleEnabled({ URL_OWN_BUBBLE_ENABLED: 'true' })).toBe(true);
  });

  it('dark, splitUrlBubbles leaves the caller bodies alone', () => {
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', '');
    expect(splitUrlBubbles([`${SENTENCE}\n${PAGE}`])).toEqual([`${SENTENCE}\n${PAGE}`]);
  });

  it('lit, splitUrlBubbles puts the URL in its own bubble', () => {
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    expect(splitUrlBubbles([`${SENTENCE}\n${PAGE}`])).toEqual([SENTENCE, PAGE]);
  });

  it('dark, urlOwnBubbleBodies leaves the body as one send', () => {
    expect(urlOwnBubbleBodies(`${SENTENCE}\n${PAGE}`)).toEqual([`${SENTENCE}\n${PAGE}`]);
  });

  it('lit, urlOwnBubbleBodies puts the URL in its own bubble', () => {
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    expect(urlOwnBubbleBodies(`${SENTENCE}\n${PAGE}`)).toEqual([SENTENCE, PAGE]);
  });

  it('keeps the first send key and names the lifted URL from it', () => {
    expect(liftedUrlSendKey('plan-notice-1', 0)).toBe('plan-notice-1');
    expect(liftedUrlSendKey('plan-notice-1', 1)).toBe('plan-notice-1:url');
    expect(liftedUrlSendKey('plan-notice-1', 2)).toBe('plan-notice-1:url:2');
    expect(liftedUrlSendKey(undefined, 1)).toBeUndefined();
  });
});
