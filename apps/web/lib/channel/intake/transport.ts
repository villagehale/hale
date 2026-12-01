import type { InboundMediaPart } from '~/lib/channel/inbound-media';
import type { LinqChatService, LinqTextDecoration } from '~/lib/channel/linq/transport';
import type { MessageTransport } from '~/lib/channel/transport-address';
import type { HeldQuestion } from '~/lib/integrations/held-reply';

/**
 * VIL-237 · M2 — the raw two-way SMS transport, deliberately smaller than the loop's
 * `Channel` seam (lib/channel/types.ts). That seam sends to a RESOLVED PARENT
 * (`send({ userId, rendered })`) and enforces loop policy on the way; intake has no
 * parent yet — the whole point is that the number arrives before the account — so it
 * addresses a bare E.164 and carries no policy at all. Two interfaces, not one
 * widened one: nothing in intake should be able to reach a loop template, and no loop
 * caller should be able to text an unresolved number.
 *
 * Provider-neutral: M2 ships the
 * interface plus {@link FakeTransport}, and a real CPaaS adapter lands behind the SAME
 * `send` later — the state machine and its tests depend on the contract only.
 */

/** A normalized inbound message, already lifted out of whatever the provider posted. */
export interface InboundMessage {
  /** The sender's number as the provider gave it — normalized by the caller, never
   * stored raw (rule #1: it is hashed + encrypted the moment it is used). An
   * unsupported form is rejected by `normalizePhoneE164` before any ledger write. */
  from: string;
  body: string;
  /**
   * Linq parts that were not text. Absent on SMS and on a text-only turn.
   * The coach reads an image from its url; a video is named, not downloaded.
   */
  media?: readonly InboundMediaPart[];
  /** The provider's own id for this inbound. The idempotency key: a carrier retry
   * carries the SAME id, which is how a duplicate is told from a real second text. */
  providerId: string;
  receivedAt: Date;
  /** When Linq says it was sent. Null when it did not say (`receivedAt` is then Hale's own
   * clock, which a redelivery moves). Absent off Linq's message webhook. */
  sentAt?: Date | null;
  /** The pipe the message arrived on. Absent means 'sms'. The webhook always sets it. */
  transport?: MessageTransport;
  /** Linq chat id when `transport` is `imessage`. The within-request reply (a STOP
   * ack) sends back into this chat. Absent on SMS. */
  chatId?: string;
  /** True when this text arrived in a Linq group. The contact-card share is
   * 1:1 only and does not fire into a group. */
  isGroup?: boolean;
  /** The service Linq said carried this text when `transport` is `imessage`: a chat on
   * the Linq line can be iMessage, SMS or RCS. Absent when Linq did not say, and on SMS. */
  service?: LinqChatService;
  /** When the webhook this text came on stops waiting for Hale: Linq's start of the attempt
   * plus its response timeout. Bubbles intake paces never run past it. Absent when no
   * webhook waits on the answer. */
  answerBy?: Date;
  /**
   * Whose hourly inbound budget this text spends. Absent is `sender`: the per-number
   * `sms-inbound` cap, which every caller written before group onboarding v2 means.
   * `chat` says the Linq door has already charged a family-group turn to that chat's
   * `linq-group-inbound` budget, so a busy group cannot use up a parent's 1:1 hour.
   */
  budget?: 'sender' | 'chat';
  /**
   * VIL-348 — the provider's OWN keyword handling already matched this message AND
   * already replied to the sender, so Hale's acknowledgment would be the second one.
   *
   * `null` is the ordinary case and it is a NAMED absence, not an unknown (rule #11):
   * it means the provider answered nothing and the whole reply is Hale's to send.
   * Provider-neutral like the rest of this interface — the field says what happened,
   * not which vendor's parameter carried it.
   *
   * ONLY THE ACKNOWLEDGMENT IS SUPPRESSED. Every consent write, every audit row and
   * every ledger row still happens: the provider's list is not Hale's ledger, and a
   * STOP that revokes nothing on our side because a carrier answered it first is the
   * CASL failure this field exists to avoid. What it buys is that a parent who asked
   * to be left alone gets one confirmation rather than two.
   */
  providerAnsweredKeyword?: 'stop' | 'start' | 'help' | null;
}

/** What one `send` carries. `mediaUrls`, when present, must be non-empty absolute
 * PUBLIC urls — the provider fetches them itself, so nothing behind our auth can go. */
export interface OutboundMessage {
  to: string;
  body: string;
  /**
   * Attachments, as urls the PROVIDER fetches. Absent means a plain text message.
   *
   * THE CONTRACT FOR IMPLEMENTERS (rule #11): an implementation that cannot carry
   * media must THROW on a send that asks for it. Dropping the attachment and
   * delivering the body is the silent no-op the rule exists to forbid — the parent
   * would read a sentence about a card that never arrived, and nothing would be
   * logged. Present-but-empty is likewise a caller bug, not "no media": it means an
   * attachment was intended and is missing, so it is refused rather than downgraded.
   */
  mediaUrls?: string[];
  /**
   * VIL-474 · styling for ranges of `body`, chosen by Hale's AI (usually the one
   * fact that matters, like the time or the venue). Absent is plain text. Only the
   * iMessage leg renders it; SMS sends the same `body` unchanged, which is the
   * correct downgrade because the words are identical either way.
   */
  decorations?: readonly LinqTextDecoration[];
  /**
   * A later answer to an ask: send into this existing iMessage chat, threaded under this
   * message (the parent's ask), while it is still `to`'s 1:1 on the Hale line; otherwise
   * to `to`, unthreaded. Text only. A transport with no threads (Preview capture) sends
   * to `to`, which for a 1:1 is the same chat, unthreaded.
   */
  replyIn?: {
    chatId: string;
    messageId: string;
    /** See `sendLinqChatMessage`: an unclear answer to the threaded try is not resent plain. */
    plainResendOnlyIfRefused?: boolean;
  };
  /** The caller's identity for this one send (Linq's idempotency key, see `linqSendKey`). */
  sendKey?: string;
  /** VIL-758 · this is the Google question (integrations/held-reply.ts). */
  heldQuestion?: HeldQuestion;
  /** See `sendLinqChatMessage`: Linq may already hold `sendKey`. */
  keyMayBeTaken?: boolean;
  /** The in-chat transport carries `sendKey` for this text even while one key per message
   * (`oneLinqKeyPerMessage`) is dark. */
  keyAlways?: boolean;
}

/** The native iMessage location-request card. SMS transports do not implement it. */
export type LocationRequestResult =
  | { status: 'sent' }
  | { status: 'not_configured' }
  | { status: 'unreachable' }
  | { status: 'refused'; code: string };

export interface ChannelTransport {
  /** This transport posts into one chat and ignores `to`. A send to anyone but the person
   * in that chat has to take the phone door instead. */
  readonly boundToChat?: true;
  /** `transport` in the result names which pipe actually carried the send, when
   * an implementation has more than one. Absent means the implementation has only
   * one pipe (the plain SMS transport, every Fake). The caller's ledger row
   * records the pipe that was used. */
  send(input: OutboundMessage): Promise<{
    providerMessageId: string;
    transport?: MessageTransport;
    /** The Linq chat a send on `transport: 'imessage'` landed in. */
    chatId?: string | null;
  }>;
  /**
   * iMessage location-request card, its own send after the text bubble.
   * Absent on SMS. A refusal is named; callers must not pretend the card left.
   */
  requestLocation?(input: { chatId: string }): Promise<LocationRequestResult>;
  /**
   * VIL-715 · one private image into this number's existing 1:1, after the text it follows.
   * The bytes never get a public URL (see `OutboundMessage.mediaUrls`). A transport without
   * it cannot carry one, and the caller names that absence (rule #11).
   */
  sendImage?(input: { to: string; png: Uint8Array; filename: string }): Promise<{
    providerMessageId: string;
    transport?: 'imessage';
    chatId?: string | null;
  }>;
}

/**
 * The test double: records every outbound send in order, and mints inbound messages
 * so a test can drive a whole conversation without a provider. `inbound()` is a
 * convenience factory, not state — the state machine is the thing under test.
 */
export class FakeTransport implements ChannelTransport {
  /** Every send verbatim, INCLUDING its media — a fake that recorded only the body
   * could never fail on a dropped attachment. */
  readonly sent: OutboundMessage[] = [];
  /** Chat ids the location-request card was asked for, in order. */
  readonly locationRequests: string[] = [];
  private counter = 0;

  async send(input: OutboundMessage): Promise<{ providerMessageId: string }> {
    this.sent.push(input);
    this.counter += 1;
    return { providerMessageId: `fake-out-${this.counter}` };
  }

  async requestLocation(input: { chatId: string }): Promise<LocationRequestResult> {
    this.locationRequests.push(input.chatId);
    return { status: 'sent' };
  }

  /** The media urls sent so far, one entry per send that carried any. */
  media(): string[][] {
    return this.sent.flatMap((s) => (s.mediaUrls ? [s.mediaUrls] : []));
  }

  /** The bodies sent so far, in order — the assertion surface for copy tests. */
  bodies(): string[] {
    return this.sent.map((s) => s.body);
  }

  /** Build an inbound message as if the parent had texted it. */
  inbound(from: string, body: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
    this.counter += 1;
    return {
      from,
      body,
      providerId: `fake-in-${this.counter}`,
      receivedAt: new Date('2026-07-30T12:00:00.000Z'),
      ...overrides,
    };
  }
}
