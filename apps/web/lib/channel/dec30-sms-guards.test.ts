import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toSmsReply } from '~/lib/channel/coach/reply';
import { sendResolvingNewChat } from '~/lib/channel/outbound-transport';
import { formatRegistrationOpen } from '~/lib/format/datetime';
import { classDayTime } from '~/lib/signup/payment-handoff/handoff';
import { noticeOpensAt } from '~/lib/signup/plan/open-clock';
import { planReplyBody } from '~/lib/signup/plan/writer';
import type { ChannelTransport } from './intake/transport';
import { fakeLinq } from './linq/one-linq-key.fixture';
import { createLinqPhoneTransport, sendLinqChatMessage } from './linq/transport';
import {
  UNRESOLVED_FIND_REF,
  linqPostedBodies,
  parentSmsOutboundViolations,
  paymentHandoffSharesBubble,
  twentyFourHourTimesIn,
} from './parent-sms-outbound-guard.fixture';

/**
 * CI guards for the Dec 30 2026 parent-SMS bugs. Each case drives a real send
 * door or a parent-visible clock, then runs the shared outbound validator.
 */

const REPO = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const FROM = '+14165550100';
const TO = '+14165550199';
const API_KEY = 'linq_test_key_not_a_secret';
const PAY_LINK = 'https://app.villagehale.com/l/PayFixture1';
const HANDBACK =
  "I hit an unexpected field on the form for Ada's Gymnastics - Beginner registration, so I stopped and nothing was charged. You can finish registering at the link.";
const STARTS_AT = new Date('2027-01-05T23:45:00.000Z');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function read(rel: string): string {
  return readFileSync(join(REPO, rel), 'utf8');
}

function armLinq(): void {
  vi.stubEnv('LINQ_API_KEY', API_KEY);
  vi.stubEnv('LINQ_FROM_E164', FROM);
}

describe('validator records the Dec 30 parent-visible strings', () => {
  it('flags the Prod link placeholder, 18:45, and a /l/ URL sharing a bubble', () => {
    expect(
      parentSmsOutboundViolations(
        ["Nice to meet you, Sam! Smithfield's 6:45 PM Gymnastics is open [link-4ea57c]."],
        { urlOwnBubble: false },
      ),
    ).toContain('link placeholder [link-4ea57c]');
    expect(
      parentSmsOutboundViolations(
        ["Ada's spot for Gymnastics - Beginner (Tue Jan 5 at 18:45) is ready to pay."],
        { urlOwnBubble: false },
      ),
    ).toContain('24-hour time 18:45');
    expect(paymentHandoffSharesBubble(`${HANDBACK}\n${PAY_LINK}`)).toBe(true);
    expect(
      parentSmsOutboundViolations([`${HANDBACK}\n${PAY_LINK}`], { urlOwnBubble: true }),
    ).toContain('payment-handoff /l/ URL shares a bubble');
  });

  it('lets a 12-hour clock, a resolved page, and a lone /l/ URL through', () => {
    expect(
      parentSmsOutboundViolations(
        ["Ada's spot for Gymnastics - Beginner (Tue Jan 5 at 6:45 PM) is ready to pay.", PAY_LINK],
        { urlOwnBubble: true },
      ),
    ).toEqual([]);
    expect(twentyFourHourTimesIn('Tue Jan 5 at 6:45 PM')).toEqual([]);
    expect(UNRESOLVED_FIND_REF.test('see [link-4ea57c]')).toBe(true);
  });

  it('flag off, a /l/ URL joined by a line break is the current default, not a violation', () => {
    expect(
      parentSmsOutboundViolations([`${HANDBACK}\n${PAY_LINK}`], { urlOwnBubble: false }),
    ).toEqual([]);
  });

  it('flags a reply that says it is sending a link when no URL follows', () => {
    expect(
      parentSmsOutboundViolations(
        [
          "That Ultra Swim 1 page didn't load just now, so I couldn't start the sign-up. Here's the link if you want to try it directly.",
        ],
        { urlOwnBubble: false },
      ),
    ).toContain('link promised without a URL');
    expect(
      parentSmsOutboundViolations(
        ["No problem, I won't register Ada. Here's the link to the registration page."],
        { urlOwnBubble: false },
      ),
    ).toContain('link promised without a URL');
    expect(
      parentSmsOutboundViolations(['The registration page is at the link below.'], {
        urlOwnBubble: false,
      }),
    ).toContain('link promised without a URL');
  });

  it('lets a link promise through when the URL is in the same bubble or the next one', () => {
    const page =
      'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US';
    expect(
      parentSmsOutboundViolations([`Here's the link if you want to try it directly. ${page}`], {
        urlOwnBubble: false,
      }),
    ).toEqual([]);
    expect(
      parentSmsOutboundViolations(["Here's the link if you want to try it directly.", page], {
        urlOwnBubble: true,
      }),
    ).toEqual([]);
    expect(
      parentSmsOutboundViolations(["Great. Here's the link above."], { urlOwnBubble: false }),
    ).toEqual([]);
  });
});

describe('link placeholder: composers and the Linq send boundary', () => {
  it('every parent composer that can emit a find-ref still resolves or drops the marker', () => {
    const intake = read('apps/web/lib/channel/intake/machine.ts');
    const card = read('apps/web/lib/channel/intake/connector-offer.ts');
    const coachSend = read('apps/web/lib/channel/router/route.ts');
    const coachReply = read('apps/web/lib/channel/coach/reply.ts');
    expect(intake).toContain("dropUnresolvedLinkMarkers(openEscapedNewlines(body), 'intake')");
    expect(intake).toContain('voiced = placeFindPages(voiced, catalogPages');
    expect(intake).toContain('voice: voiced');
    expect(intake).not.toMatch(/voice:\s*spoken\.prose/);
    expect(card).toContain("dropUnresolvedLinkMarkers(prose, 'connector_card')");
    expect(coachSend).toContain("dropUnresolvedLinkMarkers(args.body, 'coach')");
    expect(coachReply).toContain('attachLinks(');
  });

  it('Linq phone and chat doors are the last writers, and they still gate parent text', () => {
    const linq = read('apps/web/lib/channel/linq/transport.ts');
    expect(linq).toContain('const value = await gateParentText(part.value)');
    expect(linq).toContain('const gatedText = await gateParentText(input.text)');
    expect(linq).toContain('urlOwnBubbleBodies(body)');
    expect(linq).toContain('urlOwnBubbleBodies(input.text)');
  });

  it('a coach reply that still carries an unresolved marker does not keep it', () => {
    const reply = toSmsReply('Swim is Tuesday. [link-abcdef]', {
      children: [],
      now: new Date('2026-12-30T18:20:44.000Z'),
      activityLinks: [],
    });
    expect(parentSmsOutboundViolations([reply], { urlOwnBubble: false })).toEqual([]);
    expect(reply).not.toMatch(UNRESOLVED_FIND_REF);
  });
});

describe('12-hour SMS clocks', () => {
  it('classDayTime, formatRegistrationOpen, and noticeOpensAt speak 12-hour, never 18:45', () => {
    const classClock = classDayTime(STARTS_AT, 'America/Toronto');
    const openClock = formatRegistrationOpen(STARTS_AT, 'America/Toronto', 'America/Toronto');
    const notice = noticeOpensAt(
      STARTS_AT,
      'UTC',
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/1',
      'anc.ca.apm.activecommunities.com',
    );
    expect(classClock).toBe('Tue Jan 5 at 6:45 PM');
    expect(openClock).toBe('Tue Jan 5 at 6:45 PM');
    expect(notice.local).toBe('Tue Jan 5 at 6:45 PM');
    for (const clock of [classClock, openClock, notice.local]) {
      expect(clock).toBeTruthy();
      expect(parentSmsOutboundViolations([`Ready at ${clock}.`], { urlOwnBubble: false })).toEqual(
        [],
      );
    }
  });

  it('classDayTime still hands the writer through formatRegistrationOpen, not hourCycle h23', () => {
    const handoff = read('apps/web/lib/signup/payment-handoff/handoff.ts');
    const classFn = handoff.slice(handoff.indexOf('export function classDayTime'));
    const body = classFn.slice(0, classFn.indexOf('export function', 1));
    expect(body).toContain('formatRegistrationOpen');
    expect(body).not.toContain("hourCycle: 'h23'");
    const format = read('apps/web/lib/format/datetime.ts');
    const openFn = format.slice(format.indexOf('export function formatRegistrationOpen'));
    expect(openFn).toContain('hour12: true');
    expect(openFn).not.toContain("hourCycle: 'h23'");
  });
});

describe('payment-handoff /l/ URL own bubble follows the flag contract', () => {
  const mixed = planReplyBody(HANDBACK, PAY_LINK);

  it('flag off, the phone door still sends the joined body as one text', async () => {
    armLinq();
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', '');
    const linq = fakeLinq([], { directChat: CHAT });
    await createLinqPhoneTransport({ fetch: linq.fetch }).send({ to: TO, body: mixed });
    expect(linq.bubbles).toEqual([mixed]);
    expect(parentSmsOutboundViolations(linq.bubbles, { urlOwnBubble: false })).toEqual([]);
  });

  it('flag on, the phone door puts the /l/ URL in its own bubble', async () => {
    armLinq();
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    const linq = fakeLinq([], { directChat: CHAT });
    await createLinqPhoneTransport({ fetch: linq.fetch }).send({
      to: TO,
      body: mixed,
      sendKey: 'plan-notice-1',
    });
    expect(linq.bubbles).toEqual([HANDBACK, PAY_LINK]);
    expect(linq.bubbles[1]).toBe(PAY_LINK);
    expect(parentSmsOutboundViolations(linq.bubbles, { urlOwnBubble: true })).toEqual([]);
  });

  it('flag on, the chat door puts the /l/ URL in its own bubble', async () => {
    armLinq();
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    const posted: string[] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      posted.push(...linqPostedBodies([[_url, init]]));
      return Response.json(
        { chat_id: CHAT, message: { id: `msg-${posted.length}` } },
        { status: 201 },
      );
    });
    await sendLinqChatMessage({ chatId: CHAT, text: mixed, fetch: fetchMock, sendKey: 'chat-1' });
    expect(posted).toEqual([HANDBACK, PAY_LINK]);
    expect(parentSmsOutboundViolations(posted, { urlOwnBubble: true })).toEqual([]);
  });

  it('flag on, sendResolvingNewChat puts the /l/ URL in its own bubble', async () => {
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    const sent: string[] = [];
    const transport: ChannelTransport = {
      async send(input) {
        sent.push(input.body);
        return { providerMessageId: `prov-${sent.length}` };
      },
    } as ChannelTransport;
    await sendResolvingNewChat(transport, { to: TO, body: mixed, sendKey: 'resolve-1' });
    expect(sent).toEqual([HANDBACK, PAY_LINK]);
    expect(parentSmsOutboundViolations(sent, { urlOwnBubble: true })).toEqual([]);
  });

  it('the four send doors still split URLs when the flag is lit', () => {
    expect(read('apps/web/lib/channel/linq/transport.ts')).toContain('urlOwnBubbleBodies');
    expect(read('apps/web/lib/channel/outbound-transport.ts')).toContain('urlOwnBubbleBodies');
    expect(read('apps/web/lib/channel/linq/family-outbound.ts')).toContain('urlOwnBubbles');
    expect(read('apps/web/lib/channel/intake/machine.ts')).toContain('urlOwnBubbles');
    expect(read('apps/web/lib/channel/router/route.ts')).toContain('urlOwnBubbles');
    expect(read('apps/web/lib/channel/join/route.ts')).toContain('urlOwnBubbles');
    expect(read('apps/web/lib/channel/caregiver/route.ts')).toContain('urlOwnBubbles');
    expect(read('apps/web/lib/channel/linq/connect-link-1to1.ts')).toContain('urlOwnBubbleBodies');
    expect(read('apps/web/lib/channel/linq/secret-santa-send.ts')).toContain('urlOwnBubbleBodies');
  });
});

describe('signup retry notice slot follows the flag contract', () => {
  it('planNoticeDedupeKey still keys per attempt when the flag is lit', () => {
    const notice = read('apps/web/lib/signup/plan/notice.ts');
    expect(notice).toContain('signupPlanNoticePerAttemptEnabled');
    expect(notice).toContain('planNoticeAttemptId');
    expect(notice).toContain('`${base}:${attempt}`');
  });
});
