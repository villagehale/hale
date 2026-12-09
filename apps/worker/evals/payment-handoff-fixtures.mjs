/**
 * Situations for the payment handoff skills. The numbered spec sentences were not in
 * the repo, so these are the situations T1–T11 and the reply readings, not lines to send.
 * A cached-only run lists each one until it is recorded live.
 */

const LINK = 'https://app.villagehale.com/l/PayFixture1';

function notice(id, moment, extra = {}) {
  return {
    id,
    kind: 'notice',
    facts: {
      moment,
      link: extra.link === undefined ? LINK : extra.link,
      program: 'Preschool Swim Sat 9:00',
      childFirstName: 'Ada',
      providerHost: 'register.example-rec.test',
      priceCents: 9800,
      currency: 'cad',
      confirmationNumber: extra.confirmationNumber ?? null,
      amountCents: extra.amountCents ?? null,
      holdMinutes: extra.holdMinutes ?? 12,
      rerun: extra.rerun ?? false,
      language: null,
    },
  };
}

export const PAYMENT_HANDOFF_FIXTURES = Object.freeze([
  notice('T1', 'pay_link'),
  notice('T2', 'nudge', { link: null }),
  notice('T3', 'paid', {
    link: 'https://app.villagehale.com/api/ics/event/fixture',
    confirmationNumber: 'R-55120',
    amountCents: 9800,
  }),
  notice('T4', 'declined', { link: null, holdMinutes: 0 }),
  notice('T5', 'full', { link: null, holdMinutes: 0 }),
  notice('T6', 'expired_retry', { link: null, holdMinutes: 0, rerun: true }),
  notice('T7', 'expired_idle', { link: null, holdMinutes: 0, rerun: false }),
  notice('T8', 'not_paid_yet', { link: null }),
  notice('T9', 'never_mind', { link: null, holdMinutes: 0 }),
  notice('T10', 'try_again_queued', { link: null, holdMinutes: 0, rerun: true }),
  notice('T11', 'try_again_held', { link: null }),
  {
    id: 'R1',
    kind: 'reply',
    text: 'I paid it just now',
    status: 'paying',
    program: 'Preschool Swim Sat 9:00',
    providerHost: 'register.example-rec.test',
    verdict: 'says_paid',
  },
  {
    id: 'R2',
    kind: 'reply',
    text: 'never mind, drop this one',
    status: 'paying',
    program: 'Preschool Swim Sat 9:00',
    providerHost: 'register.example-rec.test',
    verdict: 'never_mind',
  },
  {
    id: 'R3',
    kind: 'reply',
    text: 'can you try that signup again',
    status: 'expired',
    program: 'Preschool Swim Sat 9:00',
    providerHost: 'register.example-rec.test',
    verdict: 'try_again',
  },
  {
    id: 'R4',
    kind: 'reply',
    text: 'what time is the dentist tomorrow',
    status: 'paying',
    program: 'Preschool Swim Sat 9:00',
    providerHost: 'register.example-rec.test',
    verdict: 'unrelated',
  },
  {
    id: 'R5',
    kind: 'reply',
    text: 'ok',
    status: 'paying',
    program: 'Preschool Swim Sat 9:00',
    providerHost: 'register.example-rec.test',
    verdict: 'unclear',
  },
]);

export const PAYMENT_HANDOFF_NEEDS_RERECORD = Object.freeze(
  PAYMENT_HANDOFF_FIXTURES.map((fixture) => fixture.id),
);
