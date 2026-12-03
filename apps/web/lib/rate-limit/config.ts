import type { RateLimitOptions } from './limiter';

/**
 * Per-route caps for the abuse-prone endpoints. Keyed by a stable route label
 * (also the `route` column value), so the limit and the limited surface live in
 * one place. The inbound ingest webhook is capped per source family (flooding).
 *
 * These are deliberately GENEROUS — a silent guard against bots and runaway
 * loops, NEVER a wall a real family hits. Each is set well above the realistic
 * peak so a 99th-percentile human stays clear; only a script trips it.
 * They are not the free-tier fair-use line. That proposal lives in
 * `lib/billing/free-tier.ts` and is not enforced here.
 *
 * - ingest (120/min/source): a real per-family forwarder (email/calendar)
 *   delivers a handful of signals a minute even on a busy day; a flood is
 *   hundreds. 120 sits far above legitimate traffic yet well under a flood, so it
 *   stops the flood without ever throttling a real source.
 * - auth (20/min/IP): phone sign-in and the texted connect link share one per-IP
 *   window. A human requests a code a handful of times a minute; 20 is far above
 *   that yet blunts code and token guessing from one source.
 * - avatar-upload (20/hour/user): a child photo is set once and replaced rarely, so
 *   even a parent tidying every child's photo in one sitting is a handful. 20/hour is
 *   far above that yet stops a script from running up storage/bandwidth on the private
 *   bucket. Per-user (the upload cost is the uploader's), on an HOUR window.
 * - sms-otp-send (5/hour/user): each send costs an SMS and texts a real number, so
 *   this is a genuine cap (fail-closed), not a bot guard. A parent enrolling retries
 *   a code once or twice; five per hour covers that while blunting SMS-pumping /
 *   toll fraud. The 60s resend cooldown handles rapid taps; this bounds the hour.
 * - sms-otp-verify (10/hour/user): bounds code-guessing on top of the 3-attempt
 *   per-code lockout — a brute-force loop can't outrun both. Fail-closed.
 */
export const RATE_LIMITS = {
  ingest: { limit: 120, windowSec: 60 },
  auth: { limit: 20, windowSec: 60 },
  // Keyed by the link's row: one dead connect link earns its own parent one fresh text an
  // hour, however often it is tapped. Fail-closed.
  'connect-dead-link': { limit: 1, windowSec: 3600 },
  'avatar-upload': { limit: 20, windowSec: 3600 },
  'sms-otp-send': { limit: 5, windowSec: 3600 },
  'sms-otp-verify': { limit: 10, windowSec: 3600 },
  // One MCP assistant grant can make quick read bursts, but no human-approved
  // connection needs more than two tool calls per second sustained. Fail-closed.
  'mcp-tool': { limit: 120, windowSec: 60 },
  // VIL-147 · a parent asking to read a 13+ teen's raw content. Every request
  // notifies the TEEN, so an unbounded endpoint is a way to pester a child, not just
  // a write-amplification problem. A parent with a real worry asks about a handful of
  // rows; 10/hour is far above that and well below anything that reads as pressure.
  // Fail-closed: a limiter outage must not remove the only guard on that.
  'teen-content-grant': { limit: 10, windowSec: 3600 },
  // Dynamic client registration is public and cheap but persistent. Per-IP.
  'mcp-register': { limit: 20, windowSec: 3600 },
  // Authorization-code exchange is public and bearer-sensitive. Per-IP.
  'mcp-token': { limit: 60, windowSec: 60 },
  // A signed-in parent explicitly approves a connection. Per-user, fail-closed.
  'mcp-authorize': { limit: 20, windowSec: 3600 },
  // VIL-237 inbound SMS intake, per NUMBER (the blind index — the raw number never
  // reaches the limiter table). Each inbound can cost a model call AND an outbound
  // SMS, so this is a genuine cap, not a bot guard. A whole intake conversation is
  // 3-5 texts; 30/hour leaves a parent who retypes, corrects, and chats far clear of
  // it while stopping a script from running up spend or pumping SMS traffic. Over the
  // limit the machine goes SILENT — replying would hand an attacker the amplification.
  'sms-inbound': { limit: 30, windowSec: 3600 },
  // VIL-777 · a 1:1 iMessage sender that is an Apple ID email, per HANDLE (the blind
  // index). The same conversation and the same cost as 'sms-inbound', so the same budget.
  'email-handle-inbound': { limit: 30, windowSec: 3600 },
  // Group onboarding v2 · the family GROUP, per CHAT (the Linq chat id). Spent only by a
  // group message Hale decided to answer (linq/group-turn-reader.ts) — chatter between
  // parents spends nothing — and in place of the sender's 'sms-inbound' above, so a busy
  // group cannot use up a parent's own 1:1 hour. The same 30/hour: it is the same cost,
  // a model call and a reply, and one chat is one conversation. Over it the group goes
  // SILENT, for the reason 'sms-inbound' does.
  'linq-group-inbound': { limit: 30, windowSec: 3600 },
  // Inbound EMAIL, per SENDER ADDRESS (the blind index — the raw address never reaches
  // the limiter table, same as the phone one above). The same budget as its SMS twin on
  // purpose: it is the same conversation arriving through a different door, so one
  // channel must not grant a sender more turns than the other. It bounds a real cost —
  // each inbound provokes a provider fetch to retrieve the body, and later a model call
  // and a reply. Email is cheaper to send in bulk than SMS, which argues for a cap, not
  // a looser one; a parent writing a few emails an hour stays far clear.
  'email-inbound': { limit: 30, windowSec: 3600 },
  // VIL-352 · the FORWARDING door, per FAMILY. Stacked on top of 'email-inbound' above and
  // keyed differently on purpose: that one keys on the sender, which on this door is the
  // SCHOOL, so one busy sender forwarded by several families would share a single bucket
  // and the noisiest household would silence the rest. The family is the only party whose
  // spend this bounds — each forward from an allowed sender costs a triage and an
  // extraction — so it is also the only honest key. 20/hour sits far above a parent
  // clearing a morning's mail while stopping a misconfigured filter from pointing a whole
  // mailbox at us. Checked BEFORE the ledger claim, so a throttled forward costs nothing
  // and leaves no row claiming it was handled — it is REFUSED, not deferred: the webhook
  // answers 200 and the message is dropped, because a 5xx would turn a spend cap into a
  // delay (svix would redeliver it inside the same hour) and a sustained 5xx is how a
  // provider disables the whole inbound endpoint. Named and counted as
  // `forward_rate_limited` instead.
  'email-forward': { limit: 20, windowSec: 3600 },
  // VIL-245 · rsvp (20/hour/IP): the PUBLIC, unauthenticated RSVP write — the one
  // endpoint in Hale a stranger can POST to with no account. An HOUR window, not a
  // minute, because this is a genuine cap rather than a bot guard: the damage is a real
  // host opening their guest list to junk names, and unlike a cost meter nothing else
  // in the system would notice. Per-IP, the only identifier a guest has. A household
  // answering one invite submits once, maybe twice after a correction; a shared office
  // or family NAT could plausibly send a handful. 20/hour sits far above every honest
  // pattern yet leaves a stuffing script nowhere to go. Fail-closed.
  rsvp: { limit: 20, windowSec: 3600 },
  // Sign-in codes texted to a number that already owns an account, per NUMBER (the
  // blind index — the raw number never reaches the limiter table, the discipline
  // 'sms-inbound' above set). The same budget as its enrolment twin 'sms-otp-send' on
  // purpose: it is the same cost (a real SMS to a real handset) reached through a
  // different door, so signing out must not buy anyone a fresh allowance. A parent
  // claiming their account asks once, maybe twice after a mistyped digit; 5/hour covers
  // that while blunting SMS-pumping against a number an attacker does not hold. The 60s
  // resend cooldown handles rapid taps; this bounds the hour. Fail-closed — this is the
  // send limit on an UNAUTHENTICATED endpoint, so a limiter outage must not lift it.
  'claim-phone-send': { limit: 5, windowSec: 3600 },
  // VIL-220 inbound-router AGENT turns, per PARENT. Narrower than sms-inbound above and
  // stacked on top of it: that one bounds texts per number, this one bounds only the
  // expensive half — a model call plus its tool work — so a parent whose hour is spent
  // can still approve, decline, and file a "done" for free. An intense back-and-forth
  // with Hale is a handful of turns; 20/hour sits far above that while stopping a
  // runaway loop behind a legitimate number from running up spend. Over the limit the
  // parent is answered gently and the turn is dropped, NOT silently swallowed.
  'sms-agent-turn': { limit: 20, windowSec: 3600 },
  // The checkout success page state, per Stripe Checkout Session id, for the browser that
  // proved it made the checkout or a signed-in parent of the family that paid. Each answer reads family rows and can make a Linq
  // read of the payer's chat. The pending page polls every 4s for a minute, so a real
  // payer sends about 16 in their busiest minute; 30 stays clear of that and a reload or
  // two. Over it the route answers the Stripe facts alone, the same as a stranger gets.
  'checkout-session-view': { limit: 30, windowSec: 60 },
  // Naming the phone Stripe collected without the browser's proof, per Checkout Session,
  // across the code and verify routes. A buyer in another browser names it once, enters a
  // code in one to three tries and perhaps reloads; 10 an hour covers that, and nobody can
  // search for the number. A window, not a lifetime count: a stranger who holds the
  // id can stall a buyer without proof only while they keep naming numbers, and the buyer
  // who holds the proof is never stalled. Fail-closed. A proven browser never spends one.
  'checkout-unproven-phone': { limit: 10, windowSec: 3600 },
  // VIL-918 · one opaque text-start token per click. The marketing site may call
  // this from its own server, so the IP is a flood cap, not a per-parent cap.
  // 600 a minute stops a script filling the table and still leaves a busy minute
  // of real taps clear. Fail-closed. The per-id cap below is the parent's own.
  'text-start': { limit: 600, windowSec: 60 },
  // The same mint, per browser distinct id (hashed before it is stored as the
  // limiter key). A double-tap is two. Twenty an hour is a stuck button, not a
  // person. Fail-closed.
  'text-start-id': { limit: 20, windowSec: 3600 },
} as const satisfies Record<string, RateLimitOptions>;

export type RateLimitRoute = keyof typeof RATE_LIMITS;
