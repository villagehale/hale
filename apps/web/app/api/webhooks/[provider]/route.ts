import { type NextRequest, NextResponse, after } from 'next/server';
import { founderFamilyIdOrNull } from '~/lib/analytics/founder-family';
import { deliverUnboundCheckoutPurchase, reportBillingPurchase } from '~/lib/billing/conversions';
import { ensureFirstYearScheduleForEvent } from '~/lib/billing/first-year-schedule';
import { recordBillingNoticeIntent } from '~/lib/billing/notices/record';
import { boundWhileEnding, withBoundFamily } from '~/lib/billing/pricing-checkout';
import { HOT_QUEUE_EXPIRE_SECONDS } from '~/lib/cron/drain';
import { kickDrain } from '~/lib/cron/kick-drain';
import { db } from '~/lib/db';
import { googlePushSyncEnabled } from '~/lib/integrations/google-push-flag';
import { handleGooglePushNotification } from '~/lib/integrations/google-push-handle';
import { pushWebhookDeps } from '~/lib/integrations/google-push-runtime';
import { pageOps } from '~/lib/monitoring/failure-page';
import { getQueue } from '~/lib/queue';
import { getAdapter } from '~/lib/webhooks/registry';
import { resolveFamilyFromWebhook } from '~/lib/webhooks/resolve-family';
import { verifyStripeBillingSignature } from '~/lib/webhooks/stripe-billing';
import { applyStripeBillingEvent } from '~/lib/webhooks/stripe-billing-apply';

interface RouteContext {
  params: Promise<{ provider: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  const { provider: rawProvider } = await context.params;
  const adapter = getAdapter(rawProvider);
  if (!adapter) {
    return NextResponse.json({ error: 'unsupported_provider' }, { status: 404 });
  }
  const provider = adapter.provider;

  const rawBody = await req.text();
  const signature = req.headers.get('x-webhook-signature') ?? req.headers.get('stripe-signature');

  // ── B18 Stripe billing contract ──────────────────────────────────────────
  // Stripe billing events are a DIFFERENT contract from agent-pipeline signals:
  // they transition plan_tier, they do NOT flow to events.ingested. Stripe LIVE
  // is blocked (no keys), so the verify gate is a named TODO that returns 501
  // until STRIPE_WEBHOOK_SECRET exists. We NEVER process an unverified billing
  // event — a forged event could grant a paid tier for free. On `verified` the
  // event is applied to families.plan_tier idempotently (applyStripeBillingEvent);
  // absent STRIPE_WEBHOOK_SECRET the gate returns not_configured → 501 and nothing
  // is applied, byte-identical to the dormant no-op.
  if (provider === 'stripe') {
    const verification = verifyStripeBillingSignature(signature, rawBody);
    if (verification.status === 'not_configured') {
      return NextResponse.json(
        { error: 'stripe_billing_not_live', detail: verification.reason },
        { status: 501 },
      );
    }
    if (verification.status === 'invalid') {
      return NextResponse.json(
        { error: 'invalid_signature', detail: verification.reason },
        { status: 401 },
      );
    }
    let billingEvent: unknown;
    try {
      billingEvent = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
    }
    // Sale prices cover the first year only. A new subscription on one gets a
    // schedule that renews it at the regular price. Never throws; a failure
    // pages #ops and the next subscription event retries.
    await ensureFirstYearScheduleForEvent(billingEvent, {
      page: (reason) =>
        pageOps(db(), { site: 'billing_first_year_unscheduled', facts: { reason } }),
    });
    billingEvent = await withBoundFamily(db(), billingEvent);
    const applied = await applyStripeBillingEvent(billingEvent);
    const founderFamilyId = await founderFamilyIdOrNull(db());
    if (applied.status === 'applied') {
      try {
        await reportBillingPurchase(billingEvent, process.env, fetch, undefined, founderFamilyId);
      } catch (err) {
        console.warn('billing conversions: report failed', {
          err: err instanceof Error ? err.name : 'unknown',
        });
      }
    }
    // No family yet. The claim lives inside the deliver function. A database
    // error propagates so Stripe retries; a send error does not.
    if (applied.status === 'unbound') {
      await deliverUnboundCheckoutPurchase(
        db(),
        billingEvent,
        process.env,
        fetch,
        undefined,
        undefined,
        undefined,
        founderFamilyId,
      );
    }
    if (applied.status === 'retry') {
      return NextResponse.json({ status: 'retry', reason: applied.reason }, { status: 503 });
    }
    // After conversions on purpose: a retry of this event answers `duplicate` and would
    // never report the purchase again. A thrown write stays a 500 so Stripe redelivers.
    await recordBillingNoticeIntent(db(), billingEvent, applied);
    // Nothing was claimed, so Stripe's next delivery applies it.
    if (applied.status === 'unbound' && (await boundWhileEnding(db(), billingEvent))) {
      return NextResponse.json({ status: 'retry', reason: 'purchase_bound' }, { status: 503 });
    }
    const body: { status: string; opsAlert?: string } = { status: applied.status };
    if (applied.status === 'refund_ready') {
      body.opsAlert = applied.opsAlert;
    }
    return NextResponse.json(body, { status: 200 });
  }

  // ── Gmail / Calendar push (VIL-401) ───────────────────────────────────────
  // Flag off keeps the registry path below, which refuses every request (501)
  // and never ingests. Flag on verifies the push and runs the existing connector
  // sync for that connection. The notification body is NOT an events.ingested
  // payload — a channel ping is not an email and not a calendar item.
  if ((provider === 'gmail' || provider === 'gcal') && googlePushSyncEnabled()) {
    const result = await handleGooglePushNotification({
      provider,
      headers: req.headers,
      rawBody,
      deps: pushWebhookDeps(db(), getQueue),
    });
    if (result.body.status === 'synced') {
      const origin = process.env.APP_URL ?? new URL(req.url).origin;
      after(() => kickDrain(origin));
    }
    return NextResponse.json(result.body, { status: result.status });
  }

  // ── Signal providers dispatch through the registry ────────────────────────
  // The adapter's verify() is the structural gate: a not-yet-live leg returns
  // `not_configured` → 501 (known-but-not-live, mirroring stripe-billing) and
  // the request NEVER reaches ingestion. A configured-but-bad signature → 401.
  // Only `verified` continues to extract → ingest.
  const verification = adapter.verify(signature, rawBody);
  if (verification.status === 'not_configured') {
    return NextResponse.json(
      { error: 'provider_not_live', detail: verification.reason },
      { status: 501 },
    );
  }
  if (verification.status === 'invalid') {
    return NextResponse.json(
      { error: 'invalid_signature', detail: verification.reason },
      { status: 401 },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  const familyId = await resolveFamilyFromWebhook(provider, payload);
  if (!familyId) {
    // Acknowledge but drop — we don't have a family bound to this signal.
    return NextResponse.json({ status: 'unbound' }, { status: 200 });
  }

  const event = adapter.toIngestedEvent(familyId, payload as Record<string, unknown>);

  const queue = await getQueue();
  await queue.send('events.ingested', event, { expireInSeconds: HOT_QUEUE_EXPIRE_SECONDS });

  // Kick the drain so an inbound signal flows through the pipeline now rather
  // than waiting up to 60s for the next cron tick (the cron is the safety net).
  const origin = process.env.APP_URL ?? new URL(req.url).origin;
  after(() => kickDrain(origin));

  return NextResponse.json({ status: 'queued' }, { status: 200 });
}
