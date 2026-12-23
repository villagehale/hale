/** The pg-boss queue the durable channel.send jobs ride (drained by lib/cron/drain). */
export const CHANNEL_SEND_QUEUE = 'channel.send';

/**
 * VIL-214 · A3 — the inbound counterpart: one job per text from a parent whose family
 * is already past intake, for C1 to answer. Deliberately NOT `events.ingested`: that
 * queue carries SIGNALS to be classified, and a conversation turn is neither a signal
 * nor classify-worthy — routing it there would run a parent's reply through the wrong
 * pipeline (scout decision on VIL-214).
 *
 * A3 only PRODUCES. The consumer lands with C1; until then the durable record is the
 * channel_messages row the producer writes, and an undrained job simply expires.
 */
export const CHANNEL_MESSAGE_RECEIVED_QUEUE = 'channel.message.received';

/**
 * THE HOT PATH — the only queue a parent's text has to travel to be answered.
 *
 * {@link CHANNEL_SEND_QUEUE} is deliberately NOT in it. The router replies straight
 * through the transport (channel/router/route.ts sendReply), so the outbound queue is
 * not on the reply path at all; asking for it would put a parent's question behind a
 * brief-and-reminder backlog for no benefit. Everything else the turn produces — an
 * approval the parent texted YES to, a signal to classify — is not what they are
 * waiting on, and the every-minute cron reaps it.
 *
 * It lives beside the queue name for the same reason the policy does: the doors kick a
 * drain of exactly this slice, and /api/health/crons watches exactly this slice for the
 * oldest unfinished turn. A lane that named one queue of its own would keep reading
 * 'ok' through a stall on the day a second one joins the set.
 */
export const INBOUND_TURN_QUEUES: readonly string[] = [CHANNEL_MESSAGE_RECEIVED_QUEUE];

/**
 * VIL-220 · C1 — the queue POLICY, which is what makes the singleton key mean anything.
 *
 * pg-boss enforces a singleton key only where the policy says to (its unique index is
 * declared `WHERE policy = …`), and 'singleton' is the one policy that means "one job
 * per key active at a time, the rest wait their turn" — 'short' and 'stately' REJECT
 * the extra jobs instead, which would drop a parent's second text. Together with a
 * per-conversation key that is per-conversation FIFO.
 *
 * It lives here beside the queue name, in the module with no runtime imports, because
 * the producer (inbound-deps) and the consumer (cron/drain) both need it and
 * neither should reach through the other to get it. cron/drain is imported for its
 * expiry constant by every route that approves an action, and inbound-deps pulls
 * a db handle and a queue client — an import edge between them would put both on that
 * path for the sake of one string.
 *
 * The key on each job is per parent, not one key for the queue (inbound-deps.ts).
 * A single shared key is a global lock: one active job, expired or not, is the only
 * job the queue can run. Per parent keeps that parent's texts in order and lets
 * every other parent — including a co-parent in the same family — run beside them.
 */
export const CHANNEL_MESSAGE_RECEIVED_POLICY = 'singleton';

/**
 * THE DEFER CEILING — how long Hale will hold a parent's text waiting for a model.
 *
 * The router throws a turn back when the provider is unreachable (router/route.ts
 * TurnDeferred), so the retry policy is no longer queue plumbing: it IS the product
 * decision about how late an answer may be before it stops being worth sending.
 *
 * pg-boss's backoff (its failJobs plan) schedules the nth retry uniformly in
 * `[delay·2^(n-1), delay·2^n)` seconds. With 15s and 8 retries that is roughly:
 *
 *   15-30s · 30-60s · 1-2m · 2-4m · 4-8m · 8-16m · 16-32m · 32-64m
 *
 * — a total window of about one to two hours, with the first four attempts inside the
 * first ten minutes, which is where the overwhelming majority of provider outages end.
 * The drain runs every minute, so the backoff and not the cron is what sets the pace.
 *
 * PAST THE CEILING THE PARENT IS NEVER ANSWERED, and that is the founder's chosen
 * trade rather than an oversight: an apology arriving two hours after a question is
 * worse than silence, because it is a notification that tells them nothing and asks them
 * to remember what they wanted. The job dead-letters instead of vanishing, so the
 * abandoned turn is a row you can count (see {@link CHANNEL_MESSAGE_RECEIVED_DLQ}).
 *
 * These sit on the QUEUE rather than on each send, which is how the policy converges on
 * an environment where the queue already exists — see inbound-deps.ts, where
 * createQueue + updateQueue are run as a pair for exactly that reason.
 *
 * A `turn_timeout` is not this window. The drain retunes that job to
 * {@link TURN_CUTOVER_RETRY} before it fails, so a deadline miss retries within a few
 * minutes and then stops. Every other deferral keeps the long window below.
 */
export const CHANNEL_MESSAGE_RECEIVED_RETRY = {
  retryLimit: 8,
  retryDelay: 15,
  retryBackoff: true,
} as const;

/**
 * How a turn that missed its deadline is re-driven.
 *
 * pg-boss draws each wait uniformly from `[delay·2^n, delay·2^(n+1))` seconds, where
 * `n` is the retry count already spent. With delay 20 that is about 20–40s, then
 * 40–80s, then 80–160s. `retryLimit` 3 is three re-drives after the first attempt, so
 * the parent is answered or the job dead-letters inside a few minutes. The queue's own
 * {@link CHANNEL_MESSAGE_RECEIVED_RETRY} stays the long window for every other deferral.
 */
export const TURN_CUTOVER_RETRY = {
  retryLimit: 3,
  retryDelay: 20,
  retryBackoff: true,
} as const;

/**
 * Where a turn goes when the ceiling is reached — pg-boss's own dead-letter queue, so
 * the ceiling is a NAMED outcome rather than a job that quietly stops existing (rule
 * #11). The drain consumes it, logs `turn_expired_unanswered`, and sends nothing.
 *
 * It covers every terminal path, not just the one the drain watches: a job that expires
 * mid-flight because the function died is failed by pg-boss's own timeout sweep, which
 * runs through the same plan and lands in the same place.
 */
export const CHANNEL_MESSAGE_RECEIVED_DLQ = 'channel.message.received.dead';

/**
 * How long one inbound turn may run before the router fails it and the drain
 * moves on. A 2-pass live search measured ~95–115s on production, so 180s
 * leaves that search room to finish. Well under the platform's 800s function
 * wall, and under the queue expiry below so a live turn is not reaped while
 * it is still inside its own budget.
 */
export const TURN_DEADLINE_MS = 180_000;

/**
 * When the slow coach is still going, stop waiting and ask a fast model for a real
 * short reply. 68s stays the cutover for turns that are not in a live search.
 * It leaves {@link TURN_DEADLINE_MS} minus this, minus the send headroom, for
 * that reply to finish well before the hard deadline.
 */
export const TURN_CUTOVER_MS = 68_000;

/**
 * How long the Gemini fast-reply attempt may think. The attempt timeout
 * ({@link TURN_FAST_REPLY_ATTEMPT_MS}) and one timeout retry of that same size
 * fit inside it. A Bedrock failover after that miss uses its own window and may
 * finish after {@link TURN_DEADLINE_MS}; the cutover holds the turn tail so
 * that reply can still be sent.
 */
export const TURN_FAST_REPLY_BUDGET_MS = 12_000;

/** Seconds kept after the fast reply so the send and the claim still fit before 180s.
 * A deadline with less room than this does not arm the cutover. */
export const TURN_FAST_REPLY_HEADROOM_MS = 2_000;

/** One Gemini attempt inside the fast reply. A timeout retries Gemini once on
 * a fresh window of this size, then Bedrock on Bedrock's own window. A 5xx
 * still fails over after Gemini's short retries. The turn abort is not a
 * failover, so the attempt and its timeout retry have to fit inside
 * {@link TURN_FAST_REPLY_BUDGET_MS}. */
export const TURN_FAST_REPLY_ATTEMPT_MS = 5_000;

/**
 * After the last retry still cannot finish, one more model attempt may run
 * before the job dead-letters. Long enough for a Gemini retry and the Bedrock
 * Sonnet 4.6 failover, and inside the inbound queue expiry.
 */
export const TURN_LAST_RESORT_BUDGET_MS = 30_000;

/**
 * Bound for one DB read on the turn (an open-question reader, GATE 2c, GATE
 * 2c-bis). A stalled read degrades; it does not hold the turn.
 */
export const CALL_TIMEOUT_MS = 8_000;

/**
 * Bound for `offDomain.consider`. Longer than {@link CALL_TIMEOUT_MS} because
 * the screen is a model call with its own client budget, and shorter than
 * {@link TURN_DEADLINE_MS} so a hung screen cannot outlive the turn.
 */
export const OFF_DOMAIN_BUDGET_MS = 60_000;

/**
 * Active-job expiry for {@link CHANNEL_MESSAGE_RECEIVED_QUEUE} only.
 *
 * The other hot queues keep {@link HOT_QUEUE_EXPIRE_SECONDS} (900s), which sits
 * above the 800s function wall so a killed worker is the only thing an expiry
 * can redeliver. This queue cannot: it is per-parent singleton, and a job that
 * stays `active` until 900s blocks every later text from that parent.
 *
 * Every drain sweeps expiry before it fetches, so this number is only safe if a
 * live job can never reach it. A job is claimed only when its turn starts
 * ({@link CHANNEL_MESSAGE_RECEIVED_BATCH_SIZE}), so its active age is the turn
 * deadline, plus the timeout path's settle writes (route.ts), plus the drain's own
 * complete/fail. The back-to-back settle and its grouping read (router/burst.ts) run
 * inside the turn deadline, so they add nothing to that age. The trailed workstream
 * extract is handed to `waitUntil` and is not part of that age. 270s sits 90s
 * above {@link TURN_DEADLINE_MS} and below the function wall, so a dead turn
 * frees the key in minutes. Re-drives are safe — the turn ledger
 * (router/turn-ledger.ts) answers a text at most once.
 */
export const CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS = 270;

/**
 * Inbound turns are claimed one at a time. A claimed job is `active`, so a batch
 * fetched ahead of its turns would age the unstarted ones into
 * {@link CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS} and another drain's sweep would
 * reap them while this drain still holds them.
 */
export const CHANNEL_MESSAGE_RECEIVED_BATCH_SIZE = 1;

/** The log outcome for a turn that ran out of retries. A DATA value: it is what
 * telemetry counts, so it is never renamed with the code. */
export const TURN_EXPIRED_UNANSWERED = 'turn_expired_unanswered';

/**
 * Named outcomes for an inbound from a known parent that did not get a reply,
 * or that gave up on one read and continued. DATA values, same rule as
 * {@link TURN_EXPIRED_UNANSWERED}: telemetry and audit rows count them, so
 * they are never renamed with the code.
 *
 *   turn_timeout       — the turn's own deadline fired. Nothing sent. Job fails.
 *   turn_deferred      — handed back to the queue (model down, or the same).
 *   reader_timeout     — one open-question read stalled and was treated as closed.
 *   gate_timeout       — GATE 2c / 2c-bis did not finish. The turn continued.
 *   off_domain_timeout — the off-domain screen did not finish. The turn continued.
 *   unreachable        — a parent with no live channel. Nothing sent (CASL).
 */
export const TURN_TIMEOUT = 'turn_timeout';
export const TURN_DEFERRED = 'turn_deferred';
export const READER_TIMEOUT = 'reader_timeout';
export const GATE_TIMEOUT = 'gate_timeout';
export const OFF_DOMAIN_TIMEOUT = 'off_domain_timeout';
export const TURN_UNREACHABLE = 'unreachable';

/**
 * SMS reliability audit P0-3 — the OUTBOUND ceiling, cut from the same cloth as
 * {@link CHANNEL_MESSAGE_RECEIVED_RETRY}. `channel.send` used to ride pg-boss's
 * defaults (two retries zero seconds apart, no dead letter), so a transient provider
 * blip during a weekly-brief burst burned all three attempts inside the same blip and
 * the composed message stopped existing with no ledger row and no trace.
 *
 * Same arc as the inbound cure — 15s doubling to ~an hour, first attempts inside the
 * first minutes where provider blips overwhelmingly end — but the trade past the
 * ceiling is the opposite one: a weekly brief or a reminder arriving an hour late is
 * still worth having (nobody is holding a phone waiting on it), so the arc leans on
 * the later, longer waits rather than giving up early. Past the ceiling the job
 * dead-letters into {@link CHANNEL_SEND_DLQ}, whose drain consumer writes a terminal
 * `failed` channel_messages row — a countable outcome, never a log-only grave.
 */
export const CHANNEL_SEND_RETRY = {
  retryLimit: 8,
  retryDelay: 15,
  retryBackoff: true,
} as const;

/** Where a channel.send job that spent every retry lands. Consumed by lib/cron/drain,
 * which records the abandonment on the ledger (dispatch.ts recordAbandonedDispatch). */
export const CHANNEL_SEND_DLQ = 'channel.send.dead';

/** The ledger `error_code` for a send that ran out of retries. A DATA value: it is
 * what the founder digest and telemetry count, so it is never renamed with the code. */
export const SEND_RETRIES_EXHAUSTED = 'send_retries_exhausted';
