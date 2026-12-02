import { createHash } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { setRateLimiterForTesting } from '~/lib/rate-limit/apply';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { POST as code } from './code/route';
import { POST as open } from './open/route';
import { POST as verify } from './verify/route';

const sent: Array<{ phoneE164: string; code: string }> = [];
let test: TestDb;

vi.mock('~/lib/db', () => ({ db: () => test.database }));
vi.mock('~/lib/channels/otp-sender', () => ({
  createOtpSender: () => ({
    async sendCode(input: { phoneE164: string; code: string }) {
      sent.push(input);
      return { status: 'sent' };
    },
  }),
}));
vi.mock('~/lib/billing/pricing-bind-analytics', () => ({ recordPricingBindAnalytics: vi.fn() }));

const NOW = new Date('2026-11-30T18:00:00.000Z');
const PROOF = 'p'.repeat(43);
const OTHER_PROOF = 'q'.repeat(43);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

type Session = { id: string; phone: string; ref: string };
let serial = 0;
const stripeSessions = new Map<string, unknown>();

function nextPhone(): string {
  const digits = String(100 + serial).padStart(4, '0');
  serial += 1;
  return `+1416555${digits}`;
}

/** A paid /pricing checkout Stripe knows about. Nothing is stored until a route asks. */
function paidSession(over: { phone?: string | null; metadata?: Record<string, string> } = {}): {
  session: Session;
} {
  const phone = nextPhone();
  const id = `cs_test_route_${serial}`;
  stripeSessions.set(id, {
    id,
    payment_status: 'paid',
    customer: `cus_${id}`,
    subscription: `sub_${id}`,
    customer_details: { phone: over.phone === undefined ? phone : over.phone },
    metadata: {
      source: 'pricing_direct',
      tier: 'plus',
      sku: 'promo_plus_annual',
      currency: 'CAD',
      checkout_proof_sha256: sha256(PROOF),
      ...over.metadata,
    },
  });
  return { session: { id, phone, ref: sha256(id).slice(0, 32) } };
}

beforeAll(async () => {
  test = await createTestDb();
});

afterAll(async () => {
  await test.close();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake');
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const session = stripeSessions.get(url.pathname.split('/').at(-1) ?? '');
    if (init?.method === 'GET') {
      return session ? Response.json(session) : new Response('{}', { status: 404 });
    }
    return Response.json({});
  });
  setRateLimiterForTesting(new FakeRateLimiter());
  sent.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRateLimiterForTesting(undefined);
});

async function post(
  route: (request: Request) => Promise<Response>,
  body: Record<string, unknown>,
): Promise<{ text: string; json: Record<string, unknown>; res: Response }> {
  const res = await route(
    new Request('https://app.example.com/api/billing/pricing-checkout', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { text, json: JSON.parse(text), res };
}

async function payment(id: string) {
  const [row] = await test.database
    .select()
    .from(schema.pricingCheckoutPayments)
    .where(eq(schema.pricingCheckoutPayments.stripeSessionId, id));
  return row ?? null;
}

async function codes(id: string) {
  return test.database
    .select()
    .from(schema.pricingCheckoutCodes)
    .where(eq(schema.pricingCheckoutCodes.stripeSessionId, id));
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('the session id alone', () => {
  it('open stores the payment, sends nothing and tells no phone', async () => {
    const { session } = paidSession();

    const { text, json, res } = await post(open, { sessionId: session.id });

    expect(json).toEqual({
      direct: true,
      bound: false,
      phone: null,
      tier: 'plus',
      status: 'needs_phone',
    });
    expect(text).not.toContain(session.phone.slice(-4));
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(sent).toEqual([]);
    expect((await payment(session.id))?.phoneE164Hash).toBe(phoneBlindIndex(session.phone));

    const proven = await post(open, { sessionId: session.id, proof: PROOF });
    expect(proven.json).toMatchObject({ status: 'sent', phone: session.phone });
    expect(sent.map((row) => row.phoneE164)).toEqual([session.phone]);
  });

  it('code with another number, or with none, sends nothing and keeps no code', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });

    const other = await post(code, {
      sessionId: session.id,
      phone: '+14165550199',
      resend: true,
    });
    const none = await post(code, { sessionId: session.id, resend: true });

    expect(other.json).toMatchObject({ status: 'phone_mismatch', phone: null });
    expect(none.json).toMatchObject({ status: 'needs_phone', phone: null });
    expect(sent).toEqual([]);
    expect(await codes(session.id)).toEqual([]);
  });

  it('verify binds nothing and spends none of the buyer’s guesses', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id, proof: PROOF });
    const right = sent[0]?.code ?? '';

    for (const phone of [undefined, '+14165550199']) {
      for (const guess of ['000000', right]) {
        const { json } = await post(verify, { sessionId: session.id, code: guess, phone });
        expect(json).toEqual({ status: 'phone_mismatch' });
      }
    }

    expect((await payment(session.id))?.boundAt).toBeNull();
    expect((await codes(session.id)).map((row) => row.attemptCount)).toEqual([0]);

    const { json } = await post(verify, { sessionId: session.id, code: right, proof: PROOF });
    expect(json).toEqual({ status: 'verified' });
    expect((await payment(session.id))?.boundPhoneE164Hash).toBe(phoneBlindIndex(session.phone));
  });

  it('is told only that a payment is bound or ended, and a later code or verify changes nothing', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id, proof: PROOF });
    await post(verify, { sessionId: session.id, code: sent[0]?.code, proof: PROOF });
    const sends = sent.length;

    for (const proof of [undefined, PROOF]) {
      const opened = await post(open, { sessionId: session.id, proof });
      expect(opened.json).toMatchObject({
        status: 'already_bound',
        bound: true,
        phone: proof ? session.phone : null,
      });
      const resent = await post(code, {
        sessionId: session.id,
        phone: session.phone,
        resend: true,
        proof,
      });
      expect(resent.json).toMatchObject({
        status: 'already_bound',
        phone: proof ? session.phone : null,
      });
      const again = await post(verify, {
        sessionId: session.id,
        code: '000000',
        phone: session.phone,
        proof,
      });
      expect(again.json).toEqual({ status: 'already_bound' });
    }
    expect(sent).toHaveLength(sends);

    const { session: gone } = paidSession();
    await post(open, { sessionId: gone.id });
    await test.database
      .update(schema.pricingCheckoutPayments)
      .set({ endedAt: NOW })
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, gone.id));
    const ended = await post(open, { sessionId: gone.id });
    expect(ended.json).toMatchObject({ status: 'payment_ended', phone: null });
  });

  it('tells no phone when the send to a number it named throws', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });
    vi.spyOn(test.database, 'transaction').mockRejectedValue(new Error('database down'));
    const { json } = await post(code, { sessionId: session.id, phone: session.phone });
    expect(json).toMatchObject({ status: 'send_failed', phone: null });
    expect(sent).toEqual([]);
  });
});

describe('a different number', () => {
  it('is refused without the proof and accepted with it, which then binds that number', async () => {
    const { session } = paidSession();
    const corrected = nextPhone();
    await post(open, { sessionId: session.id, proof: PROOF });
    advance(61_000);

    const refused = await post(code, { sessionId: session.id, phone: corrected, resend: true });
    expect(refused.json).toMatchObject({ status: 'phone_mismatch' });
    expect(sent).toHaveLength(1);

    const accepted = await post(code, {
      sessionId: session.id,
      phone: corrected,
      resend: true,
      proof: PROOF,
    });
    expect(accepted.json).toMatchObject({ status: 'sent', phone: corrected });
    expect(sent.map((row) => row.phoneE164)).toEqual([session.phone, corrected]);

    const bound = await post(verify, {
      sessionId: session.id,
      code: sent[1]?.code,
      phone: corrected,
      proof: PROOF,
    });
    expect(bound.json).toEqual({ status: 'verified' });
    expect((await payment(session.id))?.boundPhoneE164Hash).toBe(phoneBlindIndex(corrected));
  });

  it('a corrected number is never disclosed to, or verified by, a caller without the proof', async () => {
    const { session } = paidSession();
    const corrected = nextPhone();
    await post(open, { sessionId: session.id, proof: PROOF });
    advance(61_000);
    await post(code, { sessionId: session.id, phone: corrected, resend: true, proof: PROOF });

    const opened = await post(open, { sessionId: session.id });
    expect(opened.json).toMatchObject({ status: 'needs_phone', phone: null });
    const tried = await post(verify, {
      sessionId: session.id,
      code: sent[1]?.code,
      phone: session.phone,
    });
    expect(tried.json).toEqual({ status: 'no_pending' });
    expect((await payment(session.id))?.boundAt).toBeNull();
    expect((await codes(session.id)).every((row) => row.attemptCount === 0)).toBe(true);
  });

  it.each([
    ['a proof from another session', OTHER_PROOF],
    ['a malformed proof', 'not-a-proof'],
    ['the stored hash itself', sha256(PROOF)],
  ])('is refused with %s, logged without the proof or the id', async (_name, proof) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { session } = paidSession();

    const opened = await post(open, { sessionId: session.id, proof });
    expect(opened.json).toMatchObject({ status: 'needs_phone', phone: null });
    const moved = await post(code, {
      sessionId: session.id,
      phone: '+14165550199',
      resend: true,
      proof,
    });

    expect(moved.json).toMatchObject({ status: 'phone_mismatch' });
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ event: 'checkout_proof_mismatch' }, 'pricing checkout');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(proof);
    expect(logged).not.toContain(session.id);
  });

  it('is accepted when either of two presented proofs is the session’s', async () => {
    const { session } = paidSession();
    const { json } = await post(open, {
      sessionId: session.id,
      proof: `${OTHER_PROOF}.${PROOF}`,
    });
    expect(json).toMatchObject({ status: 'sent', phone: session.phone });
  });
});

describe('a buyer who lost the proof', () => {
  it('completes with the phone Stripe collected, from the id', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });

    const asked = await post(code, { sessionId: session.id, phone: session.phone, resend: false });
    expect(asked.json).toMatchObject({ status: 'sent', phone: null });
    expect(sent.map((row) => row.phoneE164)).toEqual([session.phone]);

    const bound = await post(verify, {
      sessionId: session.id,
      code: sent[0]?.code,
      phone: session.phone,
    });
    expect(bound.json).toEqual({ status: 'verified' });
    expect((await payment(session.id))?.boundPhoneE164Hash).toBe(phoneBlindIndex(session.phone));
  });

  it('completes from the clean address alone, with no session id in hand', async () => {
    const { session } = paidSession();
    const early = await post(open, { ref: session.ref });
    expect(early.json).toEqual({ direct: false, status: 'no_payment' });
    await post(open, { sessionId: session.id });

    const opened = await post(open, { ref: session.ref });
    expect(opened.json).toMatchObject({ direct: true, status: 'needs_phone', phone: null });
    const stranger = await post(code, { ref: session.ref, phone: '+14165550199' });
    expect(stranger.json).toMatchObject({ status: 'phone_mismatch' });
    await post(code, { ref: session.ref, phone: session.phone });
    const bound = await post(verify, {
      ref: session.ref,
      code: sent[0]?.code,
      phone: session.phone,
    });

    expect(bound.json).toEqual({ status: 'verified' });
    expect(sent.map((row) => row.phoneE164)).toEqual([session.phone]);
  });

  it('enters the code already on the phone after a refresh, with one text sent', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });
    await post(code, { sessionId: session.id, phone: session.phone, resend: false });
    advance(20_000);
    await post(open, { sessionId: session.id });

    const retyped = await post(code, {
      sessionId: session.id,
      phone: session.phone,
      resend: false,
    });
    expect(retyped.json).toMatchObject({ status: 'sent' });
    expect(sent).toHaveLength(1);

    const bound = await post(verify, {
      sessionId: session.id,
      code: sent[0]?.code,
      phone: session.phone,
    });
    expect(bound.json).toEqual({ status: 'verified' });
  });

  it('can ask for the code again, to the same number only', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });
    await post(code, { sessionId: session.id, phone: session.phone, resend: false });
    advance(61_000);
    const again = await post(code, { sessionId: session.id, phone: session.phone, resend: true });
    expect(again.json).toMatchObject({ status: 'sent' });
    expect(sent.map((row) => row.phoneE164)).toEqual([session.phone, session.phone]);
  });

  it('cannot be completed when Stripe stored no number, which only the proof can replace', async () => {
    const { session } = paidSession({ phone: null });
    await post(open, { sessionId: session.id });
    const typed = await post(code, { sessionId: session.id, phone: session.phone });
    expect(typed.json).toMatchObject({ status: 'phone_mismatch' });
    const proven = await post(code, {
      sessionId: session.id,
      phone: session.phone,
      proof: PROOF,
    });
    expect(proven.json).toMatchObject({ status: 'sent', phone: session.phone });
  });
});

describe('guessing the number', () => {
  it('stops after ten tries an hour across code and verify, and the right number then answers the same', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });
    for (let n = 0; n < 5; n += 1) {
      await post(code, { sessionId: session.id, phone: '+14165550199' });
      await post(verify, { sessionId: session.id, code: '000000', phone: '+14165550199' });
    }

    const wrong = await post(code, { sessionId: session.id, phone: '+14165550199' });
    const right = await post(code, { sessionId: session.id, phone: session.phone });
    const rightVerify = await post(verify, {
      sessionId: session.id,
      code: '000000',
      phone: session.phone,
    });

    expect(right.text).toBe(wrong.text);
    expect(rightVerify.json).toEqual({ status: 'phone_mismatch' });
    expect(sent).toEqual([]);

    const proven = await post(open, { sessionId: session.id, proof: PROOF });
    expect(proven.json).toMatchObject({ status: 'sent', phone: session.phone });

    advance(3_600_000);
    const { session: next } = paidSession();
    await post(open, { sessionId: next.id });
    await post(code, { sessionId: next.id, phone: next.phone });
    expect(sent.at(-1)?.phoneE164).toBe(next.phone);
    const later = await post(code, {
      sessionId: session.id,
      phone: session.phone,
      resend: true,
    });
    expect(later.json).toMatchObject({ status: 'sent' });
  });

  it('refuses when the limiter is down, and a proven buyer still gets the code', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setRateLimiterForTesting({
      async check() {
        throw new Error('limiter down');
      },
    });
    const { session } = paidSession();
    await post(open, { sessionId: session.id });
    const typed = await post(code, { sessionId: session.id, phone: session.phone });
    expect(typed.json).toMatchObject({ status: 'phone_mismatch' });
    expect(sent).toEqual([]);
    const proven = await post(open, { sessionId: session.id, proof: PROOF });
    expect(proven.json).toMatchObject({ status: 'sent' });
  });
});

describe('a payment stored before its proof was', () => {
  it('takes the hash from Stripe once the browser shows a proof, and never replaces one', async () => {
    const { session } = paidSession();
    await post(open, { sessionId: session.id });
    await test.database
      .update(schema.pricingCheckoutPayments)
      .set({ checkoutProofHash: null })
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, session.id));

    const { json } = await post(open, { sessionId: session.id, proof: PROOF });
    expect(json).toMatchObject({ status: 'sent', phone: session.phone });
    expect((await payment(session.id))?.checkoutProofHash).toBe(sha256(PROOF));
  });

  it('a session created with no proof is never proven', async () => {
    const { session } = paidSession({ metadata: { checkout_proof_sha256: 'junk' } });
    const { json } = await post(open, { sessionId: session.id, proof: PROOF });
    expect(json).toMatchObject({ status: 'needs_phone', phone: null });
    expect((await payment(session.id))?.checkoutProofHash).toBeNull();
    expect(sent).toEqual([]);
  });
});
