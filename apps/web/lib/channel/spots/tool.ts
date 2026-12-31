import { type RegisteredTool, defineTool } from '@hale/agent';
import type { PlanTier } from '@hale/types';
import { z } from 'zod';
import { entitlementsForFamily } from '~/lib/billing/max-entitlements';
import { deidentifyActivitySubject } from '~/lib/channel/activity/deidentify';
import type { BoundActivityReader } from '~/lib/channel/activity/reader';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { resolveKnownFindPage } from '~/lib/channel/coach/known-finds';
import { f14EnabledFor } from '~/lib/channel/f14';
import { isGsm7 } from '~/lib/channel/sms-segments';
import { liveWatchCapRefusal } from '~/lib/channel/watches/cap';
import type {
  ClassAvailabilityReader,
  ClassAvailabilityReading,
} from '~/lib/registration/class-availability';
import { registrationPageUrl } from '~/lib/registration/page';
import { zonedNaiveInstant } from '~/lib/registration/sequence/prepare';
import type { FetchPage } from '~/lib/registration/verify-sweep';
import { urlSeenThisTurn } from '~/lib/signup/offer-tool';
import { type ActiveNetSpotReading, activeNetSpotRef, readActiveNetSpot } from './activenet';
import { type SpotReading, readSpot } from './availability';
import { anyPageSpotWatchEnabled, watchedSpotsEnabled } from './flag';
import type { SpotWatchIntent } from './store';
import { SPOT_PORTAL_HOSTS, type SpotUrlRefusal, sanitizeSpotUrl } from './url';
import { PAGE_SOURCE } from './watch-reading';

/**
 * VIL-337 · `watch_for_opening` — the one verb that starts a watch.
 *
 * IT WRITES NOTHING, like the two verbs it is built on (`promise_activity_followup`,
 * `offer_full_plan`): the row is minted against the outbound message that carried the
 * arming sentence, and that message is still being composed while this runs. So the
 * handler decides, and the intent rides out of the turn to the router.
 *
 * EVERY REFUSAL IS A SENTENCE THE MODEL READS MID-TURN, never a boolean. A watch is a
 * standing promise to text a household until the class starts, and the four ways it can be
 * wrong are four different true things to say — "they never agreed to be texted", "that
 * is not a page I can read", "that class is not full, here is the link", "give me a
 * label without a name in it". A tool that answered `{ watching: false }` would let the
 * model choose which of those to tell the parent, and the one it chose on 2026-08-20
 * was the comfortable one.
 *
 * THE READ IS LIVE AND IN THIS TURN, which is the property that makes the ack honest: a
 * watch is armed only against a page that a fetch, six seconds ago, said was FULL with
 * registration OPEN. Everything cheaper than that fetch — consent, the registry, the
 * label gate — is asked first, so a refusal costs a municipal server nothing.
 */

/**
 * The arming read's budget. Deliberately under the coach's own turn budget and well
 * under the sweep's: a parent is holding a phone, and a portal that cannot answer in six
 * seconds is one this turn declines to wait for rather than one it fails over.
 */
export const MINT_FETCH_TIMEOUT_MS = 6_000;

export interface SpotWatchPorts {
  /** The RAW body, not the stripped page: a BookMe4 course carries its availability in
   * a <script> block that `createFetchPage`'s strip deletes (verify-sweep.ts). */
  fetchBody: FetchPage;
  /** The household's own names, for the label gate. The same reader phase 0 uses, so
   * the set of labels refused here is exactly the set the outbound redactor replaces. */
  reader: Pick<BoundActivityReader, 'householdNames'>;
  /** Has this parent said yes to Hale texting first? Read through the port the outbound
   * gate itself uses, so a watch cannot be armed for a household the gate would then
   * silently refuse to text (outbound-gate.ts). */
  watchConsentGranted: (parentUserId: string) => Promise<boolean>;
  /** A page outside the PerfectMind registry, read by the model on the DNS-pinned
   * fetcher (registration/class-availability.ts). Asked only while that flag is on. */
  readClassAvailability: ClassAvailabilityReader;
  /** An ActiveNet activity page. The sweep already polls these; arming reads the same document. */
  readActiveNetSpot?: (pageUrl: string) => Promise<ActiveNetSpotReading>;
  /** The parent's message this turn, verbatim. */
  parentWords: string;
  /** Pages a tool put in front of the parent this turn. Never a URL read off a photo or a
   * PDF that the parent did not type (photoFactWatchLinks). */
  linksThisTurn: () => readonly { title: string; url: string }[];
  /**
   * Lit COACH_KNOWN_FIND_SIGNUP_ENABLED: `url` may be a find ref or the provider
   * item id of a page Hale already holds.
   */
  knownFindSignup?: boolean;
  /** The family row's plan. Absent treats the household as Plus. */
  planTier?: PlanTier;
  /** Live watches already on this household (spots + provider subscriptions). */
  countLiveWatches?: (familyId: string) => Promise<number>;
  /** True when this family already has a live watched-spot row for this page. */
  hasLiveSpotWatch?: (familyId: string, sourceUrl: string) => Promise<boolean>;
}

export interface SpotWatchToolArgs extends SpotWatchPorts {
  onWatch: (watch: SpotWatchIntent) => void;
}

/** Every portal Hale has actually read, as a parent would hear them listed. */
function portalList(): string {
  const labels = Object.values(SPOT_PORTAL_HOSTS).map((portal) => portal.portalLabel);
  if (labels.length === 0) return 'no portals yet';
  if (labels.length === 1) return labels[0]!;
  return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
}

/** WHY THIS LINK CANNOT BE WATCHED, in the words the model will use. Per reason rather
 * than one sentence, because "that is not a course page" and "that portal is not one I
 * read" send a parent to two different next moves. */
function urlRefusal(reason: SpotUrlRefusal): string {
  const portals = portalList();
  switch (reason) {
    case 'host_not_allowed':
      return `That link is not a portal I can read. I can only watch ${portals} - tell the parent that plainly, and do not offer to watch anything else.`;
    case 'not_https':
      return 'That link is not a secure address, so I will not poll it. Ask the parent to copy the link out of their browser bar on the course page itself.';
    case 'has_credentials':
      return 'That link carries a sign-in in it, so I will not store or poll it. Ask the parent for the plain course-page address without their login in it.';
    case 'too_long':
      return 'That link is far too long to be a course page. Ask the parent to open the class itself and copy the address from there.';
    case 'not_a_course_page':
      return `That is not a course page I can read. I can only watch ${portals} course pages - ask the parent for the link from the course itself, not from the search results.`;
  }
}

/** WHY THIS LABEL CANNOT BE STORED. It never quotes the label back: the refusal exists
 * because that string held something that must not be repeated (rule #1). */
const LABEL_REFUSAL = {
  names_a_person: `That label names somebody in the family, and a name never goes into a message Hale sends unprompted. Call watch_for_opening again with the class alone - "Tuesday preschool swim", no names.`,
  rewritten:
    'That label carries something I will not store - a name, a school, an address, a date or an age. Call watch_for_opening again with the class in a few words, in plain terms.',
  not_gsm7:
    'That label has a character a text message cannot carry - a curly quote, a long dash or an emoji. Call watch_for_opening again with plain punctuation.',
  question:
    'That label has a question mark in it, and the opening text may not ask a parent anything. Call watch_for_opening again with the class as a plain phrase.',
  empty:
    'That label is empty. Call watch_for_opening again with the class in a few words - it is what the parent will read months from now.',
} as const;

/** WHY THIS PAGE IS NOT WATCHABLE, off what the read actually returned. */
function readingRefusal(reading: SpotReading, portalLabel: string): string | null {
  if (reading.state === 'unreadable') {
    return `I cannot read that page - it does not carry a class ${portalLabel} publishes. Ask the parent to send the link from the course page itself.`;
  }
  if (reading.state === 'not_registrable') {
    if (reading.reason === 'future') {
      return 'Registration for that class is not open yet, so there is no spot to watch for. Tell the parent the doors are not open on it at all.';
    }
    if (reading.reason === 'offline') {
      return 'That class is not bookable online, so watching the page would tell the parent nothing. Tell them they have to take that one up with the city.';
    }
    return `Registration for that class is not open - ${portalLabel} shows it closed. Tell the parent that, and do not offer to watch it.`;
  }
  if (reading.state === 'open') {
    const seats = reading.model.SpotsLeft;
    return `There is nothing to wait for - ${portalLabel} shows ${seats} ${seats === 1 ? 'spot' : 'spots'} left right now. Give the parent that link back and tell them to book it today.`;
  }
  return null;
}

function activeNetReadingRefusal(reading: ActiveNetSpotReading): string | null {
  if (reading.state === 'unreadable') {
    return 'I cannot tell from that page whether the class has room, so I have not started watching it. Tell the parent that plainly and give them the link back to check themselves.';
  }
  if (reading.state === 'not_registrable') {
    if (reading.reason === 'future') {
      return 'Registration for that class is not open yet, so there is no spot to watch for. Tell the parent the doors are not open on it at all.';
    }
    if (reading.reason === 'offline') {
      return 'That class is not bookable online, so watching the page would tell the parent nothing. Tell them they have to take that one up with the city.';
    }
    return 'Registration for that class is not open. Tell the parent that, and do not offer to watch it.';
  }
  if (reading.state === 'open') {
    const seats = reading.spotsLeft;
    const shown = seats === null ? 'room' : `${seats} ${seats === 1 ? 'spot' : 'spots'} left`;
    return `There is nothing to wait for - the class page shows ${shown} right now. Give the parent that link back and tell them to book it today.`;
  }
  return null;
}

const PAGE_URL_REFUSAL =
  'That link is not one I will read - it has to be the plain public web address of the class page. Ask the parent to copy it from their browser bar on the page itself.';

/** Cap applies to net-new watches only. An existing live row for this page is
 * not another slot, so a parent who asks again is not refused for capacity. */
async function refuseNewWatchIfCapped(
  args: SpotWatchToolArgs,
  familyId: string,
  sourceUrl: string,
): Promise<void> {
  const watchCap = entitlementsForFamily(args.planTier ?? 'plus', undefined, familyId).liveWatches;
  if (watchCap === null) return;
  const alreadyWatching = args.hasLiveSpotWatch
    ? await args.hasLiveSpotWatch(familyId, sourceUrl)
    : false;
  if (alreadyWatching) return;
  if (!args.countLiveWatches) {
    throw new Error(
      'I cannot tell how many classes this household is already watching, so I have not started another. Tell the parent that and ask them to send it again in a bit.',
    );
  }
  const live = await args.countLiveWatches(familyId);
  const capRefusal = liveWatchCapRefusal(live, watchCap);
  if (capRefusal) throw new Error(capRefusal);
}

/**
 * The page a watch call names. A find hands the model a ref and never the address, so
 * the ref a tool returned this turn is that page. A ref no tool returned stays as it
 * was written, and the course-page check refuses it before any fetch.
 */
function pageAskedThisTurn(raw: string, links: readonly { url: string }[]): string {
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
  if (!/^link-[0-9a-f]{6}$/.test(unwrapped)) return raw;
  return links.find((link) => linkRef(link.url) === unwrapped)?.url ?? raw;
}

/** WHY A LINK THE PARENT DID NOT SEND IS NOT WATCHED, even one a photo or a file showed. */
const NOT_SENT_REFUSAL =
  'The parent did not send that link in this message - a link read off a photo or a file does not count - so I have not started watching anything. Ask them to paste the link from the course page itself, as a question with a question mark.';

/** WHY THIS PAGE IS NOT WATCHABLE, off what the model reader's checked reading returned. */
function pageReadingRefusal(reading: ClassAvailabilityReading): string | null {
  switch (reading.status) {
    case 'read':
      if (reading.state !== 'open') return null;
      return 'There is nothing to wait for - the page shows room in that class right now. Give the parent that link back and tell them to book it today.';
    case 'not_registrable':
      return reading.reason === 'not_yet_open'
        ? 'Registration for that class is not open yet, so there is no spot to watch for. Tell the parent the doors are not open on it at all.'
        : 'Registration for that class is closed on its page. Tell the parent that, and do not offer to watch it.';
    case 'refused':
      return reading.reason === 'challenge_page'
        ? 'That page sits behind a bot check, so I cannot read it and have not started watching anything. Tell the parent plainly and give them the link back to check themselves.'
        : 'That page would not open for me, so I have not started watching anything. Tell the parent that and give them the link back to check themselves.';
    case 'failed':
    case 'busy':
      return 'I could not reach that page just now, so I have not started watching anything. Tell the parent that and ask them to send it again in a bit.';
    case 'unknown':
      if (reading.reason === 'session_not_found' || reading.reason === 'several_sessions') {
        return 'I could not find one class on that page that matches what the parent called it. Ask them which session it is - the day and time as the page shows it - as a question with a question mark.';
      }
      return 'I cannot tell from that page whether the class has room, so I have not started watching it. Tell the parent that plainly and give them the link back to check themselves.';
    case 'unchanged':
      return 'I cannot tell from that page whether the class has room, so I have not started watching it. Tell the parent that plainly and give them the link back to check themselves.';
  }
}

/**
 * `watch_for_opening` — start watching a full course page for a seat.
 *
 * Registered wherever its ports are wired, dark feature or not: `toAnthropicTools`
 * throws when the skill frontmatter names a tool nobody registered (agent.ts), so the
 * verb's existence is a wiring fact and the feature's darkness is the SWEEP's business.
 */
export function watchForOpeningTool(args: SpotWatchToolArgs): RegisteredTool {
  return defineTool({
    name: 'watch_for_opening',
    description: args.knownFindSignup
      ? "Start watching a FULL class for a spot to open, on a course page Hale already holds or the parent has sent. `url` is that page's address, a find `ref`, or the `providerItemId` of a class in knownFinds - never one you composed, and never a search or listing page: it has to be the page for the one class. `label` is how the parent will recognise the class months later, in a few words and in their own terms ('Tuesday preschool swim'): no name, no age, no question mark. Pass `instant: true` only when they say they want it even in the middle of the night; the default holds an overnight opening until the morning. This reads the page RIGHT NOW and only arms if it is genuinely full with registration open - anything else throws a sentence telling you what is true instead, and you say that. Once armed, Hale re-reads the page about every ten minutes and texts them itself when a spot shows up, so say you are watching it and stop. Do not ask the parent for a link Hale already has. When Hale does not hold the page, ask for the link from the course page as a question with a question mark. A statement that you need the link is not an ask."
      : "Start watching a FULL class for a spot to open, on a course page the parent has sent you. `url` is that page's address, exactly as they pasted it - never one you composed, and never a search or listing page: it has to be the page for the one class. `label` is how the parent will recognise the class months later, in a few words and in their own terms ('Tuesday preschool swim'): no name, no age, no question mark. Pass `instant: true` only when they say they want it even in the middle of the night; the default holds an overnight opening until the morning. This reads the page RIGHT NOW and only arms if it is genuinely full with registration open - anything else throws a sentence telling you what is true instead, and you say that. Once armed, Hale re-reads the page about every ten minutes and texts them itself when a spot shows up, so say you are watching it and stop. Do not call this without a link from the parent: ask for the link from the course page as a question with a question mark. A statement that you need the link is not an ask.",
    inputSchema: z.object({
      url: z.string().min(1).max(512),
      label: z.string().min(1).max(40),
      childId: z.string().min(1).optional(),
      instant: z.boolean().optional(),
    }),
    // An INVENTED host and invented GUIDs. Examples ride the cached tool grammar, which
    // sits outside the protections message content gets, and a real course link copied
    // in here would be one household's page offered to every turn (tool.ts).
    inputExamples: [
      {
        url: 'https://cityofexample.perfectmind.com/Clients/BookMe4LandingPages/CoursesLandingPage?widgetId=00000000-1111-2222-3333-444444444444&courseId=55555555-6666-7777-8888-999999999999',
        label: 'Tuesday preschool swim',
      },
      {
        url: 'https://cityofexample.perfectmind.com/Clients/BookMe4LandingPages/CoursesLandingPage?widgetId=00000000-1111-2222-3333-444444444444&courseId=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        label: 'Saturday skating',
        instant: true,
      },
    ],
    monetary: false,
    // A watch can be asked for on behalf of one child, so the teen rail resolves it
    // before the handler runs (rule #1/#5) — the same refusal the other child-scoped
    // verbs take. The label gate below is what holds when no childId is passed.
    touchesChildContent: true,
    // `{ watching: true }` and nothing else: the model has finished composing by the
    // time it calls this, and the sentence it wrote beside the call is the reply.
    registersOnly: true,
    handler: async (input, ctx) => {
      // THE DARK GATE, AND IT IS THE FIRST QUESTION. Everything under it asks whether a
      // watch would be HONEST; this asks whether anything would poll it at all. While
      // the flag is off the sweep returns before it loads a row, and a family outside
      // F14 is skipped unread (sweep.ts) — so a row armed in either state is a sixty-day
      // promise to text, made to a parent who has just been told Hale is watching, that
      // nothing keeps. Registration is deliberately NOT gated on this (coach/tools.ts):
      // the verb exists, and it refuses in a sentence the model can relay.
      if (!watchedSpotsEnabled() || !f14EnabledFor(ctx.familyId)) {
        throw new Error(
          'I cannot watch class pages for this household yet - nothing would be polling it. Tell the parent plainly that watching a page is not something I can do for them yet, and give them the link back so they can check it themselves.',
        );
      }

      // CONSENT FIRST, and on the parent who is texting. A live service-text grant is
      // enough for a class they just asked Hale to watch. An explicit no to the radar,
      // or no service-text grant at all, is one Hale may not text first.
      if (!(await args.watchConsentGranted(ctx.actor))) {
        throw new Error(
          'This household has not said yes to Hale texting them first, so I cannot watch anything for them. Say so plainly and give them the page to check themselves.',
        );
      }

      // A find shows the model a ref, not the address. Resolve that ref to the page
      // the tool returned this turn before the course-page check. A lit known-find
      // turn also resolves the provider item id of a class Hale already holds.
      const held = args.linksThisTurn();
      const asked = pageAskedThisTurn(
        args.knownFindSignup ? (resolveKnownFindPage(input.url, held) ?? input.url) : input.url,
        held,
      );

      // A link outside the registry is a page the model reader may watch, while that flag
      // is on: any public https address the live page reader would fetch.
      const link = sanitizeSpotUrl(asked);
      // The sweep already polls an ActiveNet activity from its REST document. Arming
      // has to accept the same page, or a Toronto find can be promised and never watched.
      const activeNet = !link.ok ? activeNetSpotRef(asked) : null;
      const page =
        !link.ok &&
        activeNet === null &&
        link.reason === 'host_not_allowed' &&
        anyPageSpotWatchEnabled()
          ? registrationPageUrl(asked.trim())
          : null;
      if (!link.ok && activeNet === null && page === null) throw new Error(urlRefusal(link.reason));
      if (page?.outcome === 'refused') throw new Error(PAGE_URL_REFUSAL);
      const sourceUrl = activeNet
        ? activeNet.pageUrl
        : page?.outcome === 'allowed'
          ? page.url
          : link.ok
            ? link.url
            : null;

      // THE LINK IS THE PARENT'S, the guard offer_signup uses: the whole URL as they typed
      // it, or one a tool put in front of them this turn. A URL the model typed, or one
      // only a photo or PDF carried, is refused before anything reads it.
      if (!urlSeenThisTurn(asked, args.parentWords, args.linksThisTurn())) {
        throw new Error(NOT_SENT_REFUSAL);
      }

      // THE LABEL IS THE ONE FREE-TEXT FIELD THAT SURVIVES THIS TURN. It is stored until
      // the class starts and printed inside a text Hale sends unprompted, so it crosses the
      // same gate as a search subject — and then two more, because that gate is allowed
      // to REWRITE and this field may not be rewritten.
      const householdNames = await args.reader.householdNames(ctx.familyId);
      const collapsed = input.label.replace(/\s+/g, ' ').trim();
      const gated = deidentifyActivitySubject(input.label, householdNames);
      if (!gated.ok) {
        throw new Error(
          gated.refusal === 'names_a_person' ? LABEL_REFUSAL.names_a_person : LABEL_REFUSAL.empty,
        );
      }
      // `scrubResidualPii` REWRITES ages ("3 years" → "[redacted]") and gateFreeText
      // returns the rewrite as ok. Storing it would text a parent about their
      // "[redacted]" class; refusing hands the model a sentence it can act on.
      if (gated.value !== collapsed) throw new Error(LABEL_REFUSAL.rewritten);
      // The opening text carries this label and may hold no '?' outside the URL — a
      // proactive text that asks a question is one the parent cannot answer (copy.ts).
      if (collapsed.includes('?')) throw new Error(LABEL_REFUSAL.question);
      // ONE CHARACTER OUTSIDE GSM-7 AND THE OPENING TEXT IS REFUSED - every opening,
      // months from now, by a composer no parent is watching (copy.ts not_gsm7). iOS
      // types a curly apostrophe by default, so a label that arms here and can never be
      // sent is the ordinary case rather than the exotic one.
      if (!isGsm7(collapsed)) throw new Error(LABEL_REFUSAL.not_gsm7);

      if (sourceUrl) await refuseNewWatchIfCapped(args, ctx.familyId, sourceUrl);

      if (activeNet) {
        const reading = await (args.readActiveNetSpot ?? readActiveNetSpot)(activeNet.pageUrl);
        const refusal = activeNetReadingRefusal(reading);
        if (refusal !== null) throw new Error(refusal);
        if (reading.state !== 'full' && reading.state !== 'waitlist_full') {
          throw new Error(
            'I cannot tell from that page whether the class has room, so I have not started watching it. Tell the parent that plainly and give them the link back to check themselves.',
          );
        }
        args.onWatch({
          url: activeNet.pageUrl,
          host: activeNet.host,
          portalLabel: PAGE_SOURCE,
          label: collapsed,
          instant: input.instant ?? false,
          lastState: reading.state,
          sessionStartsAt: null,
          sessionAnchor: null,
        });
        return { watching: true as const };
      }
      if (page?.outcome === 'allowed') {
        const reading = await args.readClassAvailability({
          sourceUrl: page.url,
          label: collapsed,
          anchor: null,
          lastDigest: null,
        });
        const refusal = pageReadingRefusal(reading);
        if (refusal !== null) throw new Error(refusal);
        // `pageReadingRefusal` returned null only for a read of a full or waitlist-full class.
        const read = reading as Extract<ClassAvailabilityReading, { status: 'read' }>;
        args.onWatch({
          url: page.url,
          host: new URL(page.url).hostname,
          portalLabel: PAGE_SOURCE,
          label: collapsed,
          instant: input.instant ?? false,
          lastState: read.state as 'full' | 'waitlist_full',
          // The listing's own first-class date when the reader could stand behind it;
          // null keeps the sixty-day bound for a page that never printed one.
          sessionStartsAt: read.sessionStartsAt,
          sessionAnchor: read.session,
        });
        return { watching: true as const };
      }
      if (!link.ok) throw new Error(urlRefusal(link.reason));

      let body: string;
      try {
        body = await args.fetchBody(link.url);
      } catch {
        // The portal, not Hale, and the model needs to say so rather than promise a
        // watch. The breadcrumb carries the HOST and nothing else: the error itself
        // holds the parent's url and the turn holds their label (rule #1), and a portal
        // that has stopped answering every arming turn must be visible as more than one
        // sentence to one parent (rule #11).
        console.warn(
          { host: link.host, outcome: 'mint_fetch_failed' },
          'watched spots: the arming read failed',
        );
        throw new Error(
          `I could not reach ${link.portalLabel} just now, so I have not started watching anything. Tell the parent that and ask them to send it again in a bit.`,
        );
      }
      const reading = readSpot(body, link.courseId);
      const refusal = readingRefusal(reading, link.portalLabel);
      if (refusal !== null) throw new Error(refusal);

      args.onWatch({
        url: link.url,
        host: link.host,
        portalLabel: link.portalLabel,
        label: collapsed,
        instant: input.instant ?? false,
        // Never 'open': `readingRefusal` returned null, so this read was full or
        // waitlist_full and the row starts from the state the page actually served.
        lastState: reading.state as 'full' | 'waitlist_full',
        // Read in the portal's own registry zone, never the family's or a default one.
        sessionStartsAt: zonedNaiveInstant(
          'model' in reading ? reading.model.StartDateValue : null,
          SPOT_PORTAL_HOSTS[link.host]!.timeZone,
        ),
        sessionAnchor: null,
      });
      return { watching: true as const };
    },
  });
}
