import { type Database, schema } from '@hale/db';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { coachBubblesEnabled } from '~/lib/channel/coach/bubbles';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { acceptedStatus } from '~/lib/channel/ledger';
import { type BubbleGaps, readBubbleGaps } from '~/lib/channel/linq/bubble-gap';
import { deliverFamilyOutbound } from '~/lib/channel/linq/family-outbound';
import { urlOwnBubbleEnabled } from '~/lib/channel/url-own-bubble';
import { sendLinkOnce } from '~/lib/channel/linq/link-preview';
import { chatServiceSaid } from '~/lib/channel/messaging-door';
import {
  HELD_CONSENT_UNENDED,
  createOutboundTransport,
  linqRefusedForCertain,
  readSendRefusal,
} from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { withFamilyParentTextTurn, withSignupRunSend } from '~/lib/channel/parent-text-send-gate';
import { readLineHold } from '~/lib/channel/proactive/review';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { pageOps } from '~/lib/monitoring/failure-page';
import { runBrowserUsePlanForMode } from '../browser-use/assisted-engine';
import { browserUseSignupPaymentEnabled } from '../browser-use/flag';
import { liveViewUrl } from '../browser-use/live-view';
import { releasePlanRun, settleBrowserUsePlanPayment } from '../browser-use/plan-engine';
import type { ReceiptResult } from '../browser-use/receipt';
import { browserUseSignupRunnerFromEnv } from '../browser-use/runner';
import { type SignupBubbleInput, deliverSignupBubbles } from '../deliver-bubbles';
import { markLoginLinkSent } from '../login-link/store';
import { notifyPaymentStop } from '../payment-handoff/handoff';
import { isPaymentStopDetail } from '../payment-handoff/machine';
import {
  type PaymentNoticeDraft,
  type PaymentNoticeFacts,
  createPaymentNoticeWriter,
} from '../payment-handoff/notice';
import { AskOrderUnmarked, type AskedAbout, type SendStamp, askStamp } from '../store';
import { boundPriceCents, writerTerms } from '../terms/ask';
import { refreshSignupAgeFit } from '../terms/refresh-age-fit';
import { someOfferHasTerms } from '../terms/store';
import { childFirstName, parentTimeZone, replySessions } from './conversation';
import { signupPlanNoticePerAttemptEnabled } from './flag';
import { createProviderNoticeWriter } from './notice-writer';
import { noticeOpensAt } from './open-clock';
import type { PlanNoticeKind, PlanPrepDeliver, PlanPrepDeps } from './prep';
import type { PlanNotice, PlanOutcomeNotice, PlanRunDeps } from './run';
import { planLapse, writePlanAudit } from './store';
import { planReplyMode } from './towns';
import {
  type PlanReplyTerms,
  type PlanReplyWriter,
  createPlanReplyWriter,
  planReplyBody,
  withActivityLabel,
} from './writer';

/** No readable approval: the writer still needs the addendum that explains that detail. */
const TERMS_UNREADABLE_FACTS: PlanReplyTerms = {
  free: false,
  rates: [],
  residency: 'unknown',
  tax: 'unknown',
  refund: null,
  ageFit: 'unknown',
  ageBand: null,
  prerequisite: { required: 'unknown', quote: null },
  priorChargeUnknown: false,
  unread: ['page'],
};

type ReceiptUnsent = 'transport_unsupported' | 'too_large' | 'send_failed';

export const PLAN_RECEIPT_TEMPLATE = 'signup_plan_receipt';
export const PLAN_NOTICE_TEMPLATE = 'signup_plan_notice';
export const PLAN_PREP_TEMPLATE = 'signup_plan_prep';

export interface PlanNotifierDeps {
  writer: PlanReplyWriter;
  transport: ChannelTransport;
  now: () => Date;
  /** The payment-stop writer. Production uses the model; tests stipulate the text. */
  paymentWriter?: {
    write(facts: PaymentNoticeFacts): Promise<PaymentNoticeDraft>;
  };
}

/**
 * VIL-558 · the one text after a plan's run, to the parent who approved it and to no one
 * else: it can carry a live browser on their city account.
 *
 * - The model writes it from the run's facts ({@link PlanReplyWriter}); the live-view link
 *   never reaches the model. Code re-pins its host and appends it after the text.
 * - It goes 1:1, never to a family group. The thread copy goes through `appendMessage`,
 *   which stores a placeholder in place of any live-view link (VIL-578), so the link never
 *   enters conversation history.
 * - The parent's yes is read again first. A parent who left, opted out or is held as a
 *   possible stop is not texted: `withheld`, the same code for every reason, so the
 *   family-visible audit row never says which adult did what.
 * - This is the receipt for a registration the parent set up, not an unprompted message,
 *   so it does not wait for quiet hours: a held cart cannot wait until morning.
 */
export function createPlanNotifier(
  database: Database,
  deps: PlanNotifierDeps,
): (notice: PlanOutcomeNotice) => Promise<PlanNotice> {
  return async (notice) => {
    const now = deps.now();
    const lapse = await planLapse(database, notice);
    if (lapse) {
      console.info({ offerId: notice.offerId, code: 'withheld' }, 'signup plans: notice withheld');
      return 'withheld';
    }
    const offers = schema.authorizedSignupOffers;
    const [offer] = await database
      .select()
      .from(offers)
      .where(and(eq(offers.id, notice.offerId), eq(offers.familyId, notice.familyId)))
      .limit(1);
    if (!offer?.planOpensAt) {
      console.warn({ offerId: notice.offerId, code: 'offer_gone' }, 'signup plans: notice failed');
      return 'failed';
    }
    const choices = (offer.planChoiceIds ?? []).flatMap((id) =>
      offer.sessions.filter((session) => session.id === id),
    );
    const live = liveViewUrl(notice.liveViewUrl);
    if (isPaymentStopDetail(notice.detail) && live) {
      const session = choices[0] ?? offer.sessions[0] ?? null;
      const starts = session ? new Date(session.startsAt) : null;
      const ends = session ? new Date(session.endsAt) : null;
      const told = await notifyPaymentStop(
        database,
        {
          offerId: notice.offerId,
          familyId: notice.familyId,
          parentUserId: notice.parentUserId,
          childId: offer.childId,
          providerHost: offer.providerHost,
          programLabel: offer.activityLabel,
          registrationUrl: offer.registrationUrl,
          quotedCents: notice.cartTotalCents,
          liveViewUrl: live,
          browserId: notice.browserId ?? null,
          sessionId: notice.sessionId ?? null,
          runId: notice.runId ?? null,
          holdExpiresAt: notice.holdExpiresAt,
          sessionStartsAt: starts && !Number.isNaN(starts.getTime()) ? starts : null,
          sessionEndsAt: ends && !Number.isNaN(ends.getTime()) ? ends : null,
          childFirstName: await childFirstName(database, {
            familyId: notice.familyId,
            childId: offer.childId,
          }),
          language: await readParentLanguage(database, {
            familyId: notice.familyId,
            parentUserId: notice.parentUserId,
          }),
          now,
        },
        {
          write: (facts) =>
            (
              deps.paymentWriter ?? createPaymentNoticeWriter(() => resolveReplyClient(undefined))
            ).write(facts),
          deliver: async (body) => {
            const to = await resolveSendablePhone(database, notice.parentUserId);
            if (!to) return 'withheld';
            return deliverDirect(database, deps, notice, { body, to, now });
          },
          page: async () => {
            await pageOps(database, {
              site: 'registration_text_unwritten',
              facts: { moment: 'run_notice' },
              ref: notice.offerId,
            });
          },
        },
      );
      if (told) return told;
    }
    const confirmed = notice.outcome === 'completed' && notice.confirmationNumber !== null;
    const holdMinutes =
      live && notice.holdExpiresAt
        ? Math.max(0, Math.ceil((notice.holdExpiresAt.getTime() - now.getTime()) / 60_000))
        : null;
    let shown = notice.terms?.shown ?? null;
    let approved = notice.terms?.approved ?? null;
    let detail = notice.detail;
    // A delayed notice may arrive without the bound terms. The age can still have
    // been stored after the run stopped, so the checkout text is written from the
    // current fit either way.
    if (notice.terms || notice.detail === 'age_unconfirmed') {
      const refreshed = await refreshSignupAgeFit(database, {
        offerId: notice.offerId,
        familyId: notice.familyId,
        childId: offer.childId,
        parentUserId: notice.parentUserId,
        registrationUrl: offer.registrationUrl,
        now,
      });
      if (refreshed) {
        shown = refreshed.shown;
        approved = refreshed.approved;
        // The run may have stopped on a stale age hold. If the stored age now fits,
        // the notice does not say the age could not be confirmed. A cleared hold
        // leaves the checkout hand-off: Hale stopped before paying.
        if (detail === 'age_unconfirmed' && approved?.hold !== 'age_unconfirmed') {
          detail = approved?.hold ?? (shown.age.fit === 'in_band' ? 'payment_off' : detail);
        }
      }
    }
    const terms = shown
      ? writerTerms(shown, { hold: approved?.hold ?? null })
      : notice.detail === 'terms_unreadable'
        ? TERMS_UNREADABLE_FACTS
        : undefined;
    const text = await deps.writer.write(
      withActivityLabel(
        {
          moment: 'run_finished',
          mode: planReplyMode(offer.registrationUrl),
          paymentEnabled: browserUseSignupPaymentEnabled(notice.familyId),
          childFirstName: await childFirstName(database, {
            familyId: notice.familyId,
            childId: offer.childId,
          }),
          opensAt: noticeOpensAt(
            offer.planOpensAt,
            await parentTimeZone(database, notice.parentUserId),
            offer.registrationUrl,
            offer.providerHost,
          ),
          sessions: replySessions(choices),
          // With terms the bound price is the figure to say: the stored maximum carries a tax
          // allowance that was never quoted.
          maxPriceCents: approved ? boundPriceCents(approved) : offer.planMaxPriceCents,
          waiverAccepted: offer.planWaiverAccepted,
          question: null,
          refusal: null,
          run: {
            outcome: notice.outcome,
            detail,
            confirmed,
            sessionLabel:
              notice.choiceIndex === null ? null : (choices[notice.choiceIndex]?.label ?? null),
            cartTotalCents: notice.cartTotalCents,
            amountChargedCents: notice.amountChargedCents,
            charged: notice.charged,
            liveBrowser: live !== null,
            holdMinutes,
            ...(notice.cartDifferences ? { cartDifferences: notice.cartDifferences } : {}),
          },
          language: await readParentLanguage(database, {
            familyId: notice.familyId,
            parentUserId: notice.parentUserId,
          }),
          ...(terms ? { terms } : {}),
          // A run can end before it read the row: the labels are still a page's.
          ...(!terms &&
          (await someOfferHasTerms(database, {
            familyId: notice.familyId,
            offerIds: [notice.offerId],
          }))
            ? { labelsFromPage: true }
            : {}),
        },
        offer.activityLabel,
      ),
    );
    if (text === null) {
      console.warn({ offerId: notice.offerId, code: 'unwritten' }, 'signup plans: notice failed');
      // The run pages. A page from here would land before plan_finished, and a second
      // site would tell #ops twice.
      return 'failed';
    }
    const body = planReplyBody(text, live ?? (confirmed ? null : offer.registrationUrl));
    const to = await resolveSendablePhone(database, notice.parentUserId);
    if (!to) {
      console.info({ offerId: notice.offerId, code: 'withheld' }, 'signup plans: notice withheld');
      return 'withheld';
    }
    const went = await deliverDirect(database, deps, notice, { body, to, now });
    // The image is its own send, after the text. The text never mentions it, so an image
    // that does not go cannot make the text false.
    if (went === 'sent' && notice.receipt) {
      try {
        await deliverReceipt(database, deps, notice, notice.receipt, { to, now });
      } catch (err) {
        await receiptUnrecorded(database, notice, err);
      }
    }
    return went;
  };
}

/** A confirmation screenshot of a few short lines is far below this. Larger is refused. */
export const MAX_RECEIPT_IMAGE_BYTES = 1_000_000;

/** A receipt ledger write failed. The text before it already went, so its result stands. */
async function receiptUnrecorded(
  database: Database,
  notice: PlanOutcomeNotice,
  err: unknown,
): Promise<void> {
  const page = await pageOps(database, {
    site: 'registration_receipt_unrecorded',
    facts: {},
    ref: notice.offerId,
  });
  console.error(
    { offerId: notice.offerId, page, error: err instanceof Error ? err.name : 'unknown' },
    'signup plans: receipt ledger write failed',
  );
}

/**
 * VIL-715 · the masked receipt, to the approving parent's own 1:1, never a group. Its ledger
 * row is written `queued` and marked sent only once the transport accepted it. A capture that
 * failed was already named by the run. An image that does not go is named on #ops, and what
 * became of it is audited, with no image content; the registration and the text stand either
 * way, so a failed audit write is logged and never turns a sent text into a failure.
 */
async function deliverReceipt(
  database: Database,
  deps: PlanNotifierDeps,
  notice: PlanOutcomeNotice,
  receipt: ReceiptResult,
  input: { to: string; now: Date },
): Promise<void> {
  if (!receipt.ok) return;
  const { bytes } = receipt.receipt;
  const auditDelivery = async (after: Record<string, unknown>) => {
    try {
      await writePlanAudit(database, {
        familyId: notice.familyId,
        actor: notice.parentUserId,
        offerId: notice.offerId,
        after: { step: 'plan_receipt_delivery', ...after, bytes },
      });
    } catch (err) {
      console.error(
        { offerId: notice.offerId, error: err instanceof Error ? err.name : 'unknown' },
        'signup plans: receipt delivery audit failed',
      );
    }
  };
  const unsent = async (reason: ReceiptUnsent, outcome: 'refused' | 'not_sent') => {
    await auditDelivery({ outcome, reason });
    const page = await pageOps(database, {
      site: 'registration_receipt_unsent',
      facts: { reason },
      ref: notice.offerId,
    });
    console.warn({ offerId: notice.offerId, reason, page }, 'signup plans: receipt not sent');
  };
  if (!deps.transport.sendImage) return unsent('transport_unsupported', 'not_sent');
  if (bytes > MAX_RECEIPT_IMAGE_BYTES) return unsent('too_large', 'not_sent');
  const messages = schema.channelMessages;
  const [row] = await database
    .insert(messages)
    .values({
      familyId: notice.familyId,
      parentUserId: notice.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      templateKey: PLAN_RECEIPT_TEMPLATE,
      dedupeKey: `${PLAN_RECEIPT_TEMPLATE}:${notice.offerId}`,
      status: 'queued',
      sentAt: null,
    })
    .onConflictDoNothing()
    .returning({ id: messages.id });
  if (!row) return;
  let sent: Awaited<ReturnType<NonNullable<ChannelTransport['sendImage']>>>;
  try {
    sent = await deps.transport.sendImage({
      to: input.to,
      png: receipt.receipt.png,
      filename: 'registration-receipt.png',
    });
  } catch (err) {
    await database
      .update(messages)
      .set({
        status: 'failed',
        errorCode: (err instanceof Error ? err.constructor.name : 'send_threw').slice(0, 80),
      })
      .where(and(eq(messages.id, row.id), eq(messages.familyId, notice.familyId)));
    return unsent('send_failed', 'refused');
  }
  const channel = sent.transport ?? 'imessage';
  try {
    await database
      .update(messages)
      .set({
        channel,
        status: acceptedStatus(channel),
        providerMessageId: sent.providerMessageId,
        providerChatId: sent.chatId ?? null,
        sentAt: input.now,
      })
      .where(and(eq(messages.id, row.id), eq(messages.familyId, notice.familyId)));
  } catch (err) {
    await auditDelivery({ outcome: 'accepted', ledger: 'unrecorded' });
    return receiptUnrecorded(database, notice, err);
  }
  await auditDelivery({ outcome: 'accepted' });
}

/**
 * The attempt this notice belongs to: the Browser Use run when there is one,
 * otherwise the plan_started audit row of this claim. A retry writes a new
 * plan_started, so it is a new attempt. A resume of the same claim is not.
 */
async function planNoticeAttemptId(
  database: Database,
  notice: Pick<PlanOutcomeNotice, 'offerId' | 'familyId' | 'runId'>,
): Promise<string | null> {
  const runId = notice.runId?.trim();
  if (runId) return runId;
  const audit = schema.auditLog;
  const [started] = await database
    .select({ id: audit.id })
    .from(audit)
    .where(
      and(
        eq(audit.familyId, notice.familyId),
        eq(audit.targetId, notice.offerId),
        eq(audit.actionTaken, 'authorized_signup_step'),
        sql`${audit.after}->>'step' = 'plan_started'`,
      ),
    )
    .orderBy(desc(audit.occurredAt), desc(audit.id))
    .limit(1);
  return started?.id ?? null;
}

/** Ledger key for one plan notice. Flag off: one slot per offer. Flag on: one slot per attempt. */
async function planNoticeDedupeKey(
  database: Database,
  notice: Pick<PlanOutcomeNotice, 'offerId' | 'familyId' | 'runId'>,
): Promise<string> {
  const base = `${PLAN_NOTICE_TEMPLATE}:${notice.offerId}`;
  if (!signupPlanNoticePerAttemptEnabled()) return base;
  const attempt = await planNoticeAttemptId(database, notice);
  return attempt ? `${base}:${attempt}` : base;
}

/**
 * VIL-749 / VIL-874. One ledger row per plan notice.
 * A provider id or a send time means Linq accepted it: never send again.
 * `unconfirmed:` or `retried` means this process will not try a third time.
 * Anything else never reached an acceptance, so it may be sent once.
 */
async function claimPlanNotice(
  database: Database,
  notice: PlanOutcomeNotice,
): Promise<{ action: 'send'; id: string } | { action: 'accepted' } | { action: 'stop' }> {
  const messages = schema.channelMessages;
  const dedupeKey = await planNoticeDedupeKey(database, notice);
  const [inserted] = await database
    .insert(messages)
    .values({
      familyId: notice.familyId,
      parentUserId: notice.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      templateKey: PLAN_NOTICE_TEMPLATE,
      dedupeKey,
      status: 'queued',
      sentAt: null,
    })
    .onConflictDoNothing()
    .returning({ id: messages.id });
  if (inserted) return { action: 'send', id: inserted.id };
  const [prior] = await database
    .select({
      id: messages.id,
      sentAt: messages.sentAt,
      providerMessageId: messages.providerMessageId,
      errorCode: messages.errorCode,
    })
    .from(messages)
    .where(and(eq(messages.familyId, notice.familyId), eq(messages.dedupeKey, dedupeKey)))
    .limit(1);
  if (!prior) return { action: 'stop' };
  if (prior.providerMessageId || prior.sentAt) return { action: 'accepted' };
  const code = prior.errorCode ?? '';
  if (code.startsWith('unconfirmed:') || code === 'retried') return { action: 'stop' };
  const [taken] = await database
    .update(messages)
    .set({ errorCode: 'retried' })
    .where(
      and(
        eq(messages.id, prior.id),
        eq(messages.familyId, notice.familyId),
        isNull(messages.sentAt),
        isNull(messages.providerMessageId),
        prior.errorCode === null
          ? isNull(messages.errorCode)
          : eq(messages.errorCode, prior.errorCode),
      ),
    )
    .returning({ id: messages.id });
  if (!taken) return { action: 'stop' };
  return { action: 'send', id: taken.id };
}

async function deliverDirect(
  database: Database,
  deps: PlanNotifierDeps,
  notice: PlanOutcomeNotice,
  input: { body: string; to: string; now: Date },
): Promise<PlanNotice> {
  const messages = schema.channelMessages;
  const claimed = await claimPlanNotice(database, notice);
  if (claimed.action === 'accepted') return 'sent';
  if (claimed.action === 'stop') return 'failed';
  const row = { id: claimed.id };
  const failed = async (code: string): Promise<PlanNotice> => {
    await database
      .update(messages)
      .set({ status: 'failed', errorCode: code.slice(0, 80) })
      .where(and(eq(messages.id, row.id), eq(messages.familyId, notice.familyId)));
    console.warn({ offerId: notice.offerId, code }, 'signup plans: notice failed');
    return 'failed';
  };
  let delivered: Awaited<ReturnType<typeof deliverStamped>>;
  // Lit, the URL is its own Linq send. The key lets a retry skip the sentence
  // that already went. Dark, the notice stays unkeyed, as today.
  const sendKey = urlOwnBubbleEnabled()
    ? await planNoticeDedupeKey(database, notice)
    : undefined;
  try {
    const send = () =>
      deliverStamped(
        database,
        {
          familyId: notice.familyId,
          parentUserId: notice.parentUserId,
          offerIds: [notice.offerId],
        },
        {
          familyId: notice.familyId,
          body: input.body,
          to: input.to,
          legacy: deps.transport,
          target: { channel: 'legacy' },
          shareGroupCap: false,
          now: input.now,
          ...(sendKey ? { sendKey } : {}),
        },
      );
    // The send gate lets a signup-progress claim through only inside this mark, and
    // only when a run id backs it. A notice with no run stays unmarked, so a claim
    // with no real run is still replaced.
    const runId = notice.runId?.trim() ? notice.runId.trim() : null;
    delivered = await withFamilyParentTextTurn(database, notice.familyId, () =>
      runId ? withSignupRunSend(runId, send) : send(),
    );
  } catch (err) {
    // The transport may have accepted this. Same key, no second call (VIL-749).
    return failed(`unconfirmed:${err instanceof Error ? err.constructor.name : 'send_threw'}`);
  }
  if (delivered instanceof AskOrderUnmarked) {
    // The transport was never called. A failed row under this key would make every later
    // call answer 'sent' above, so the claim is let go and a later call can send it.
    await database
      .delete(messages)
      .where(and(eq(messages.id, row.id), eq(messages.familyId, notice.familyId)));
    console.warn(
      { offerId: notice.offerId, code: delivered.message },
      'signup plans: notice failed',
    );
    return 'failed';
  }
  if (delivered.delivered.status !== 'sent') return failed(delivered.delivered.reason);
  await database
    .update(messages)
    .set({
      channel: delivered.delivered.channel,
      status: acceptedStatus(delivered.delivered.channel),
      providerMessageId: delivered.delivered.providerMessageId,
      providerChatId: delivered.delivered.chatId,
      sentAt: input.now,
    })
    .where(and(eq(messages.id, row.id), eq(messages.familyId, notice.familyId)));
  await delivered.keep(row.id);
  await threadProactiveMessage(database, {
    familyId: notice.familyId,
    parentUserId: notice.parentUserId,
    body: input.body,
  });
  return 'sent';
}

/**
 * The door for the login ask, account prep, the 30-minute reminder and the event notices.
 * Each bubble has its own ledger row beside its send; under a notice key that row is keyed
 * `signup_plan_prep:<noticeKey>:<index>`, so the sweep's retry skips a bubble that went and
 * sends one whose try failed. The login link goes once through {@link sendLinkOnce}, on the
 * chat the bubble before it used: a Linq link card on iMessage, its own text where a card
 * cannot go. A card that went is stamped sent, so the retry reuses it instead of minting a
 * second. A part that does not go stops the notice as `failed`, and the sweep sends the
 * rest next time. Each text bubble that goes stamps the offer as asked (`askStamp`), so
 * a notice that partly went still counts, and a bubble a retry skips stamps nothing again.
 *
 * Lit for bubbles (VIL-682 K5), a part that follows one this call sent, in a chat Linq said
 * is iMessage, waits the bubble gap with typing up: the model's bubbles and the card alike.
 */
export function createPlanPrepDeliver(
  database: Database,
  deps: { transport: ChannelTransport; fetch?: typeof fetch },
): PlanPrepDeliver {
  return async (input) => {
    const receipted = RECEIPTED_KINDS.has(input.kind);
    // `no_sending_line` is not a hold: the transport answers that send as `not_configured`.
    if (receipted && (await readLineHold(database)) === 'line_health') {
      console.warn(
        { offerId: input.offerId, kind: input.kind, code: 'line_held' },
        'signup plan prep: the Linq line is on hold; not sent',
      );
      return 'withheld';
    }
    const to = await resolveSendablePhone(database, input.parentUserId);
    if (!to) {
      console.info(
        { offerId: input.offerId, kind: input.kind, code: 'withheld' },
        'signup plan prep: not sent',
      );
      return 'withheld';
    }
    let carried: { channel: 'sms' | 'imessage'; chatId: string | null } = {
      channel: 'sms',
      chatId: null,
    };
    const lit = coachBubblesEnabled(input.familyId);
    // Opened at the first part that follows a send, on the chat that send used.
    let gaps: BubbleGaps | null | undefined;
    let sentHere = false;
    const pace: PrepPace = async (send, went) => {
      if (sentHere && gaps === undefined) {
        const chatId = carried.channel === 'imessage' ? carried.chatId : null;
        gaps =
          lit && chatId
            ? await readBubbleGaps({
                chatId,
                readService: () => chatServiceSaid(database, input.parentUserId, chatId),
                log: console,
              })
            : null;
      }
      const out = sentHere && gaps ? await gaps(send, went) : await send();
      sentHere = true;
      return out;
    };
    let textIndex = 0;
    for (const part of input.parts) {
      if (part.type === 'text') {
        const sent = await sendPrepText(database, deps.transport, pace, {
          ...input,
          to,
          body: part.body,
          receipted,
          dedupeKey:
            input.noticeKey === null
              ? null
              : `${PLAN_PREP_TEMPLATE}:${input.noticeKey}:${textIndex}`,
        });
        textIndex += 1;
        if (!sent) return 'failed';
        carried = sent;
        continue;
      }
      const link = await pace(
        () =>
          sendLinkOnce({
            transport: deps.transport,
            to,
            channel: carried.channel,
            chatId: carried.chatId,
            url: part.url,
            database,
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            now: input.now,
            fetch: deps.fetch,
            ...(receipted && input.noticeKey !== null
              ? { sendKey: `${PLAN_PREP_TEMPLATE}:${input.noticeKey}:link` }
              : {}),
          }),
        (sent) => sent.status !== 'not_sent',
      );
      if (link.status === 'not_sent') {
        console.warn(
          { offerId: input.offerId, kind: input.kind, why: link.why, code: link.code },
          'signup plan prep: the login link did not go',
        );
        return 'failed';
      }
      if (link.status === 'text') {
        console.info(
          { offerId: input.offerId, kind: input.kind, why: link.why },
          'signup plan prep: the login link went as a text, not a card',
        );
      }
      await markLoginLinkSent(database, {
        id: part.loginLinkId,
        familyId: input.familyId,
        now: input.now,
      });
    }
    return 'sent';
  };
}

/**
 * VIL-718 · the takeover's two texts send on receipts. The row's error code says what is known
 * about a try that was not accepted: `refused:` Linq certainly did not take it, so it is not
 * tried again; `unconfirmed:` it may have landed, so a retry goes under the same provider key
 * and Linq drops a second copy. The dedupe key is that provider key. Every other notice kind
 * keeps the door as it was.
 */
const RECEIPTED_KINDS: ReadonlySet<PlanNoticeKind> = new Set<PlanNoticeKind>([
  'takeover',
  'takeover_unfinished',
]);
const REFUSED_PREFIX = 'refused:';
const UNCONFIRMED_PREFIX = 'unconfirmed:';

function receiptCode(err: unknown): string {
  const code = readSendRefusal(err)?.code ?? 'unknown';
  // Neither left Hale, so neither may have landed; both are tried again.
  if (code === 'not_configured' || code === HELD_CONSENT_UNENDED) return code;
  return `${linqRefusedForCertain(err) ? REFUSED_PREFIX : UNCONFIRMED_PREFIX}${code}`;
}

/**
 * The row a text sends under. With a dedupe key, a bubble that already went (or is going)
 * is not sent again: its row comes back as `went`, with the chat it used. A bubble whose
 * try failed is claimed again and sent.
 */
async function claimPrepText(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    kind: PlanNoticeKind;
    dedupeKey: string | null;
    receipted: boolean;
  },
): Promise<
  | { claimed: true; id: string }
  | { claimed: false; went: { channel: 'sms' | 'imessage'; chatId: string | null } }
  /** On receipts: Linq certainly refused this text. It is not sent again. */
  | { claimed: false; went: null }
> {
  const messages = schema.channelMessages;
  const [row] = await database
    .insert(messages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      templateKey: `${PLAN_PREP_TEMPLATE}:${input.kind}`,
      dedupeKey: input.dedupeKey,
      status: 'queued',
      sentAt: null,
    })
    .onConflictDoNothing()
    .returning({ id: messages.id });
  if (row) return { claimed: true, id: row.id };
  if (input.dedupeKey === null) throw new Error('channel_messages insert returned no row');
  const [retried] = await database
    .update(messages)
    .set({ status: 'queued', errorCode: null })
    .where(
      and(
        eq(messages.dedupeKey, input.dedupeKey),
        eq(messages.familyId, input.familyId),
        eq(messages.status, 'failed'),
        input.receipted
          ? sql`coalesce(${messages.errorCode}, '') not like ${`${REFUSED_PREFIX}%`}`
          : undefined,
      ),
    )
    .returning({ id: messages.id });
  if (retried) return { claimed: true, id: retried.id };
  const [prior] = await database
    .select({
      id: messages.id,
      status: messages.status,
      channel: messages.channel,
      chatId: messages.providerChatId,
      sentAt: messages.sentAt,
    })
    .from(messages)
    .where(and(eq(messages.dedupeKey, input.dedupeKey), eq(messages.familyId, input.familyId)))
    .limit(1);
  if (!prior) throw new Error('channel_messages dedupe row not found');
  if (input.receipted && !prior.sentAt) {
    // Still `queued`: a run died mid-send. The same provider key makes sending it again safe.
    return prior.status === 'failed'
      ? { claimed: false, went: null }
      : { claimed: true, id: prior.id };
  }
  if (!prior.sentAt) {
    console.warn(
      { offerId: input.offerId, kind: input.kind, code: 'claimed_unconfirmed' },
      'signup plan prep: a bubble was claimed but never confirmed; not sending it again',
    );
  }
  return {
    claimed: false,
    went: { channel: prior.channel === 'imessage' ? 'imessage' : 'sms', chatId: prior.chatId },
  };
}

/** Wraps each send of one prep notice: the bubble gap before any after the first.
 * `went` says whether the result is a part that went. */
type PrepPace = <T>(send: () => Promise<T>, went: (result: T) => boolean) => Promise<T>;

async function sendPrepText(
  database: Database,
  transport: ChannelTransport,
  pace: PrepPace,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string;
    kind: PlanNoticeKind;
    to: string;
    body: string;
    dedupeKey: string | null;
    receipted: boolean;
    now: Date;
  },
): Promise<{ channel: 'sms' | 'imessage'; chatId: string | null } | null> {
  const messages = schema.channelMessages;
  const claim = await claimPrepText(database, input);
  if (!claim.claimed) return claim.went;
  const sendKey = input.receipted && input.dedupeKey ? input.dedupeKey : undefined;
  const failed = async (code: string): Promise<null> => {
    await database
      .update(messages)
      .set({ status: 'failed', errorCode: code.slice(0, 80) })
      .where(and(eq(messages.id, claim.id), eq(messages.familyId, input.familyId)));
    console.warn(
      { offerId: input.offerId, kind: input.kind, code },
      'signup plan prep: a text did not go',
    );
    return null;
  };
  let delivered: Awaited<ReturnType<typeof deliverStamped>>;
  try {
    delivered = await pace(
      () =>
        deliverStamped(
          database,
          {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            offerIds: [input.offerId],
          },
          {
            familyId: input.familyId,
            body: input.body,
            to: input.to,
            legacy: transport,
            target: { channel: 'legacy' },
            shareGroupCap: false,
            now: input.now,
            ...(sendKey ? { sendKey } : {}),
          },
        ),
      (sent) => !(sent instanceof AskOrderUnmarked) && sent.delivered.status === 'sent',
    );
  } catch (err) {
    if (input.receipted) return failed(receiptCode(err));
    return failed(err instanceof Error ? err.constructor.name : 'send_threw');
  }
  if (delivered instanceof AskOrderUnmarked) return failed(delivered.message);
  const went = delivered.delivered;
  if (went.status !== 'sent') {
    if (!input.receipted || went.status !== 'skipped') return failed(went.reason);
    if (went.reason === 'not_configured') return failed(went.reason);
    return failed(`${went.mayHaveLanded ? UNCONFIRMED_PREFIX : REFUSED_PREFIX}${went.reason}`);
  }
  await database
    .update(messages)
    .set({
      channel: went.channel,
      status: acceptedStatus(went.channel),
      providerMessageId: went.providerMessageId,
      providerChatId: went.chatId,
      sentAt: input.now,
    })
    .where(and(eq(messages.id, claim.id), eq(messages.familyId, input.familyId)));
  await delivered.keep(claim.id);
  return { channel: went.channel, chatId: went.chatId };
}

/**
 * One notice text about its ask, as one call: the stamp (`askStamp`) right before the
 * transport call, and the keep it owes. The caller runs `keep` with the text's ledger row
 * once that row recorded the send, so the parent's next bare answer is this ask's even if a
 * later part of the notice does not go, and the text is dated by that row (VIL-302). A send
 * that could not be marked is not made: its named failure comes back in place of the
 * delivery.
 *
 * The stamp and the transport call are never apart: a paced notice hands this whole call
 * to the bubble gap, so the gap comes before the stamp, and a text another sender starts
 * during the gap ranks below this one, which the parent gets after it.
 */
async function deliverStamped(
  database: Database,
  asks: AskedAbout,
  outbound: Parameters<typeof deliverFamilyOutbound>[1],
): Promise<
  | {
      delivered: Awaited<ReturnType<typeof deliverFamilyOutbound>>;
      keep: Awaited<ReturnType<SendStamp>>;
    }
  | AskOrderUnmarked
> {
  let keep: Awaited<ReturnType<SendStamp>>;
  try {
    keep = await askStamp(database, asks)();
  } catch (err) {
    if (err instanceof AskOrderUnmarked) return err;
    throw err;
  }
  return { delivered: await deliverFamilyOutbound(database, outbound), keep };
}

/**
 * A reminder or a close about an ask the parent already has. The number is the
 * verified channel of that parent. No number: withheld, and the log names it.
 * Each bubble is its own send, and each text bubble of an ask is an anchor.
 * The page, when there is one, is its own bubble and is not an anchor.
 */
export async function deliverSignupApprovalNote(
  database: Database,
  transport: ChannelTransport,
  input: SignupBubbleInput,
): Promise<'sent' | 'failed' | 'withheld'> {
  return deliverSignupBubbles(database, transport, input);
}

/** Login-ask, account-prep and 30-minute reminder on the same minute cron. */
export function signupPlanPrepDepsFromEnv(
  database: Database,
): PlanPrepDeps & { transport: ChannelTransport } {
  const transport = createOutboundTransport();
  return {
    writer: createProviderNoticeWriter(() => resolveReplyClient(undefined)),
    deliver: createPlanPrepDeliver(database, { transport }),
    transport,
  };
}

/** Real wiring for the cron. The engine is a named absence without BROWSER_USE_API_KEY. */
export function signupPlanDepsFromEnv(database: Database): PlanRunDeps {
  const built = browserUseSignupRunnerFromEnv();
  const engine = built.deps;
  const transport = createOutboundTransport();
  return {
    runner: engine
      ? {
          run: (input) => runBrowserUsePlanForMode(input, engine),
          release: (resume) => releasePlanRun(resume, engine),
          settlePayment: (input) => settleBrowserUsePlanPayment(input, engine),
        }
      : null,
    notifyParent: createPlanNotifier(database, {
      writer: createPlanReplyWriter(() => resolveReplyClient(undefined)),
      transport,
      now: () => new Date(),
    }),
    transport,
  };
}
