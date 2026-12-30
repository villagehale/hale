import type { Database } from '@hale/db';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { pageOps } from '~/lib/monitoring/failure-page';
import { browserUseSignupRunnerFromEnv } from '../browser-use/runner';
import { deliverSignupBubbles } from '../deliver-bubbles';
import { paymentHandoffEnabled, paymentHandoffSwitchOn } from './flag';
import { readPaymentMail } from './mail';
import { createPaymentNoticeWriter } from './notice';
import { EMPTY_PAGE, readPaymentPage } from './page-read';
import { recordPaidBooking } from './paid';
import { type PaymentPollReport, pollPaymentHandoffs } from './poll';
import { createPaymentReader } from './read';
import { type PaymentReplyTurn, answerPaymentHandoff } from './reply';
import { createPaymentReplyReader } from './reply-read';
import { keepPaymentSessionAlive } from './session-keepalive';

export async function pollPaymentHandoffsFromEnv(
  database: Database,
  now: Date,
): Promise<PaymentPollReport | null> {
  if (!paymentHandoffSwitchOn()) return null;
  const wired = browserUseSignupRunnerFromEnv();
  const api = wired.deps?.api ?? null;
  const writer = createPaymentNoticeWriter(() => resolveReplyClient(undefined));
  const reader = createPaymentReader(() => resolveReplyClient(undefined));
  const transport = createOutboundTransport();
  return pollPaymentHandoffs(database, now, {
    readPage: (input) =>
      api
        ? readPaymentPage(
            { getCdpUrl: async (browserId) => (await api.getBrowser(browserId)).cdpUrl },
            input,
          )
        : Promise.resolve({ ...EMPTY_PAGE, read: 'no_reader' }),
    keepAlive: (input) =>
      api
        ? keepPaymentSessionAlive(
            { getCdpUrl: async (browserId) => (await api.getBrowser(browserId)).cdpUrl },
            input,
          )
        : Promise.resolve('no_reader'),
    readMail: (input) => readPaymentMail(database, input),
    classify: (input) => reader.read(input),
    recordBooking: (attempt, at) => recordPaidBooking(database, attempt, at),
    write: (facts) => writer.write(facts),
    deliver: (input) =>
      deliverSignupBubbles(database, transport, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        bubbles: input.bubbles,
        dedupeKey: input.dedupeKey,
        now: input.now,
      }),
    stopBrowser: async (browserId) => {
      if (!api) throw new Error('not_configured');
      await api.stopBrowser(browserId);
    },
    page: async (input) => {
      await pageOps(database, {
        site: 'registration_text_unwritten',
        facts: { moment: 'run_notice' },
        ref: input.ref,
      });
    },
  });
}

export async function answerPaymentHandoffFromEnv(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    yieldUnclear?: boolean;
  },
): Promise<PaymentReplyTurn | null> {
  if (!paymentHandoffEnabled(input.familyId)) return null;
  const wired = browserUseSignupRunnerFromEnv();
  const api = wired.deps?.api ?? null;
  const writer = createPaymentNoticeWriter(() => resolveReplyClient(undefined));
  const reader = createPaymentReader(() => resolveReplyClient(undefined));
  const replies = createPaymentReplyReader(() => resolveReplyClient(undefined));
  const transport = createOutboundTransport();
  return answerPaymentHandoff(database, input, {
    classify: (facts) => replies.read(facts),
    readPage: (page) =>
      api
        ? readPaymentPage(
            { getCdpUrl: async (browserId) => (await api.getBrowser(browserId)).cdpUrl },
            page,
          )
        : Promise.resolve({ ...EMPTY_PAGE, read: 'no_reader' }),
    readDetection: (facts) => reader.read(facts),
    write: (facts) => writer.write(facts),
    deliver: (sent) =>
      deliverSignupBubbles(database, transport, {
        familyId: sent.familyId,
        parentUserId: sent.parentUserId,
        bubbles: sent.bubbles,
        dedupeKey: sent.dedupeKey,
        now: sent.now,
      }),
    recordBooking: (attempt, at) => recordPaidBooking(database, attempt, at),
    stopBrowser: async (browserId) => {
      if (api) await api.stopBrowser(browserId);
    },
    page: async (item) => {
      await pageOps(database, {
        site: 'registration_text_unwritten',
        facts: { moment: 'reply' },
        ref: item.ref,
      });
    },
  });
}
