import { isEnabled } from '@hale/flags';
import { namesAny } from '@hale/types';
import { isTeenChild } from '~/lib/loop/templates/reminder/core';
import { zonedLocalInstant } from '~/lib/plan/spine';
import type { Weekday } from './coach/weekday';
import { type TurnPhotoFacts, inboundPhotoFactsEnabled } from './inbound-photo-facts';
import { type PageDateRefusal, readPageDate } from './page-date';

/**
 * VIL-792 · the date on a page a parent sent, offered for their week.
 *
 * Nothing is kept here. On a lit 1:1 turn that carried a photo or a PDF, code reads the one
 * date the page's own line states (page-date.ts). The coach's calendar add may then only
 * equal it, and it holds no draft: the router writes the existing calendar-offer row once
 * the sentence that asked has gone out, and the parent's own yes to that row is what puts it
 * on the week (integrations/photo-date-offer.ts). Title, place, day and time are the page
 * read's, never the coach's words, so a line planted on the page can name no other event.
 */

/** Inert while inbound photo facts are off: there is no page read to keep a date from. */
export function inboundPhotoDatesEnabled(): boolean {
  return inboundPhotoFactsEnabled() && isEnabled('inbound-photo-dates');
}

/** The receipt for the yes must carry the title whole in two segments (offer-receipt.ts). */
const TITLE_MAX = 60;
const PLACE_MAX = 120;

export type PhotoKeepRefusal =
  | PageDateRefusal
  /** Nothing on the page could be read. */
  | 'unread'
  | 'no_title'
  | 'title_too_long'
  /** The family's time zone is not known, so a clock on a page is no instant. */
  | 'no_time_zone'
  /** A 13+ child is named on the page or in the words beside it (rule #1). */
  | 'private_child';

export type PhotoKeep =
  | {
      status: 'keepable';
      title: string;
      location: string | null;
      date: string;
      weekday: Weekday;
      times: string[];
      timeZone: string;
      readFrom: TurnPhotoFacts['readFrom'];
    }
  | { status: 'refused'; reason: PhotoKeepRefusal };

/** What the coach asked the parent about: one occasion, all of it read off the page. */
export interface PhotoDateOffer {
  title: string;
  startsAt: Date;
  location: string | null;
  timeZone: string;
  readFrom: TurnPhotoFacts['readFrom'];
}

export function photoKeepFor(input: {
  facts: TurnPhotoFacts | null;
  parentWords: string;
  children: readonly { name: string | null; dateOfBirth: string }[];
  now: Date;
  timeZone: string | null;
}): PhotoKeep {
  const { facts, now, timeZone } = input;
  const refused = (reason: PhotoKeepRefusal): PhotoKeep => ({ status: 'refused', reason });
  if (facts === null) return refused('unread');
  const teens = input.children
    .filter((child) => isTeenChild(child, now))
    .flatMap((child) => (child.name ? [child.name] : []));
  const named = [facts.title, facts.venue, facts.whenText, facts.childName, facts.notes];
  if (namesAny([...named, input.parentWords].join(' \n '), teens)) return refused('private_child');
  if (!facts.title) return refused('no_title');
  if (facts.title.length > TITLE_MAX) return refused('title_too_long');
  if (!facts.whenText) return refused('no_date');
  if (timeZone === null) return refused('no_time_zone');
  const read = readPageDate({ whenText: facts.whenText, now, timeZone });
  if (read.status === 'refused') return refused(read.reason);
  return {
    status: 'keepable',
    title: facts.title,
    location: facts.venue && facts.venue.length <= PLACE_MAX ? facts.venue : null,
    date: read.date,
    weekday: read.weekday,
    times: read.times,
    timeZone,
    readFrom: facts.readFrom,
  };
}

/** `photoFacts.keep`: what the coach may offer to keep, or why it may not. */
export function photoKeepForModel(keep: PhotoKeep): object {
  return keep.status === 'refused'
    ? { reason: keep.reason }
    : { title: keep.title, date: keep.date, weekday: keep.weekday, times: keep.times };
}

/** The page's own occasion when the proposed day and time are one it states, else why not. */
export function pageOccasion(
  keep: PhotoKeep,
  proposed: { date: string; time: string },
): PhotoDateOffer | { reason: PhotoKeepRefusal | 'not_on_the_page' } {
  if (keep.status === 'refused') return { reason: keep.reason };
  if (proposed.date !== keep.date || !keep.times.includes(proposed.time)) {
    return { reason: 'not_on_the_page' };
  }
  return {
    title: keep.title,
    startsAt: zonedLocalInstant(keep.date, proposed.time, keep.timeZone),
    location: keep.location,
    timeZone: keep.timeZone,
    readFrom: keep.readFrom,
  };
}

/** A script written without spaces has no words to bound a title by, so each of its
 * characters is one. */
const UNSPACED =
  '[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}]';
const WORD = new RegExp(`${UNSPACED}|(?:(?!${UNSPACED})[\\p{L}\\p{M}\\p{N}])+`, 'gu');

function words(text: string): string {
  return ` ${(text.normalize('NFKC').toLowerCase().match(WORD) ?? []).join(' ')} `;
}

/** Whether the text the parent got names the occasion by the page's title, word for word. */
export function namesTheOccasion(said: string, title: string): boolean {
  const wanted = words(title);
  return wanted.trim() !== '' && words(said).includes(wanted);
}
