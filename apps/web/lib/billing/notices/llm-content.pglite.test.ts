import type Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import type { PostHog } from 'posthog-node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { traceAnthropic, withLlmContext } from '~/lib/analytics/llm-trace';
import { dispatchLoopMessage } from '~/lib/channel/dispatch';
import { fakeChannel } from '~/lib/channel/fakes';
import { loadClaimShadowContext } from '~/lib/channel/reconcile/candidate-rows';
import {
  bindDispatchClaimEnforce,
  createClaimEnforcer,
} from '~/lib/channel/reconcile/claim-enforce';
import { createClaimReader } from '~/lib/channel/reconcile/claim-reader';
import { buildDispatchPorts } from '~/lib/channel/wiring';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { loopTemplateRenderer } from '~/lib/loop/templates/registry';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { composeBillingNotice } from './compose';
import { guardedChannels, runBillingNoticeTick } from './run';

/**
 * VIL-748 · with content capture on, no amount and no word of a billing text is in any
 * PostHog payload: not the writer's, not the fact check's, and not the claim read's, which
 * carries the finished text and a row per refund. The client is traced as production
 * traces it; its answers are stipulated, because what the model says is the eval's job.
 */

const AT = new Date('2026-11-23T18:00:00Z');
const PHONE = '+14165550148';
const TEXT = 'You are still on Plus. $159.00 went back to you.';
const CONTENT_KEYS = ['$ai_input', '$ai_output_choices'];

let db: TestDb;
let familyId: string;
let parentUserId: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('LOOP_SEND_ENABLED', 'true');
  vi.stubEnv('PROACTIVE_CADENCE', 'off');
  vi.stubEnv('POSTHOG_LLM_CONTENT_ENABLED', 'true');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ({ familyId, parentUserId } = await seedFamily(db.database));
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Toronto' })
    .where(eq(schema.users.id, parentUserId));
  await db.database
    .update(schema.families)
    .set({ planTier: 'plus' })
    .where(eq(schema.families.id, familyId));
  await db.database.insert(schema.parentChannels).values({
    userId: parentUserId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PHONE),
    phoneE164Hash: phoneBlindIndex(PHONE),
    verifiedAt: new Date('2026-10-01T12:00:00Z'),
  });
  await db.database.insert(schema.channelMessages).values({
    familyId,
    parentUserId,
    channel: 'imessage',
    direction: 'in',
    category: 'reply',
    status: 'delivered',
    providerChatId: 'chat-1',
    sentAt: new Date('2026-11-02T15:00:00Z'),
    createdAt: new Date('2026-11-02T15:00:00Z'),
  });
});

afterEach(async () => {
  await db.exec('truncate table families, users cascade');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Request = { tools?: unknown[]; messages: { content: unknown }[] };
type Call = 'writer' | 'check' | 'claim_read';

/** Which of the lane's three calls this is, from the request it carries. */
function callOf(request: Request): Call {
  const body = JSON.stringify(request.messages);
  if (body.includes('\\"sentences\\"')) return 'claim_read';
  return body.includes('\\"draft\\"') ? 'check' : 'writer';
}

const ANSWERS: Record<Call, unknown> = {
  writer: { text: TEXT },
  check: { reason: 'all backed', supported: true, unsupported: [] },
  claim_read: {
    reason: 'plan and refund',
    claims: [{ sentence: 1, kind: 'send_done', row: 'm1' }],
  },
};

function tracedClient() {
  const calls: Call[] = [];
  const payloads: Record<string, unknown>[] = [];
  const create = async (request: Request) => {
    const call = callOf(request);
    calls.push(call);
    const input = ANSWERS[call];
    return {
      id: 'msg',
      type: 'message',
      role: 'assistant',
      model: 'test',
      stop_reason: request.tools ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
      content: request.tools
        ? [{ type: 'tool_use', id: 'tu', name: 'answer', input }]
        : [{ type: 'text', text: JSON.stringify(input) }],
    } as unknown as Anthropic.Message;
  };
  const posthog = {
    capture: ({ properties }: { properties: Record<string, unknown> }) => {
      payloads.push(properties);
    },
    flush: async () => {},
  } as unknown as PostHog;
  const client = traceAnthropic(
    { messages: { create } } as unknown as AgentClient & { messages: { create: never } },
    { stage: 'claim_read' },
    posthog,
  ) as unknown as AgentClient;
  return { client, calls, payloads };
}

it('a refund text is written, checked, read and sent with no content in any payload', async () => {
  const { client, calls, payloads } = tracedClient();
  await db.database.insert(schema.billingNotices).values({
    familyId,
    lane: 'plan_change',
    parentUserId,
    facts: {
      eventIds: ['evt_refund'],
      refunds: [
        {
          chargeId: 'ch_1',
          refundedMinor: 15900,
          chargeMinor: 15900,
          currency: 'cad',
          full: true,
          subscriptionId: 'sub_1',
        },
      ],
    },
    lastEventAt: new Date('2026-11-23T17:50:00Z'),
    nextTryAt: AT,
  });
  const sms = fakeChannel('sms', {
    status: 'sent',
    providerMessageId: 'linq-1',
    providerChatId: 'chat-1',
    transport: 'imessage',
  });
  const enforcer = createClaimEnforcer({
    enforces: () => true,
    reader: createClaimReader({
      client,
      wait: async () => {},
      clock: () => 0,
      thinking: 'adaptive',
      timer: () => new AbortController().signal,
    }),
    loadContext: loadClaimShadowContext,
  });

  const tick = await runBillingNoticeTick(db.database, {
    env: {
      BILLING_THREAD_NOTICES_ENABLED: 'true',
      BILLING_THREAD_NOTICES_SINCE: '2026-11-01T00:00:00Z',
    },
    now: () => AT,
    runStartedAt: AT.getTime(),
    pager: { page: async () => 'paged' },
    subscriptions: {
      read: async () => ({
        status: 'active',
        createdAt: AT,
        currentPeriodEnd: new Date('2027-11-21T17:00:00Z'),
        cancelAtPeriodEnd: false,
      }),
    },
    charges: null,
    findDirectChat: async () => 'chat-1',
    compose: (input) => composeBillingNotice({ client, recordRun: async () => {}, ...input }),
    dispatch: (message, guard) =>
      dispatchLoopMessage(message, {
        ...buildDispatchPorts(db.database, {
          channels: guardedChannels({ sms }, guard),
          renderer: loopTemplateRenderer,
          now: () => AT,
        }),
        claimEnforce: bindDispatchClaimEnforce(db.database, enforcer),
      }),
  });

  expect(tick).toMatchObject({ sent: 1 });
  expect(sms.calls.map((call) => call.rendered.text)).toEqual([TEXT]);
  expect(calls).toEqual(['writer', 'check', 'claim_read']);
  await vi.waitFor(() => expect(payloads).toHaveLength(3));
  for (const payload of payloads) {
    for (const key of CONTENT_KEYS) expect(payload).not.toHaveProperty(key);
    const text = JSON.stringify(payload);
    expect(text).not.toContain('159.00');
    expect(text).not.toContain('went back');
    expect(text).not.toContain('Plus');
  }
  expect(payloads.map((p) => p.hale_stage)).toEqual(['notice', 'notice', 'claim_read']);
});

describe('positive control', () => {
  it('the same traced client with no omitContent carries the content', async () => {
    const { client, payloads } = tracedClient();
    await withLlmContext({ stage: 'notice' }, () =>
      client.messages.create({
        model: 'test',
        max_tokens: 1,
        messages: [{ role: 'user', content: '{"amount":"$159.00"}' }],
      }),
    );
    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    expect(JSON.stringify(payloads[0]?.$ai_input)).toContain('159.00');
    expect(JSON.stringify(payloads[0]?.$ai_output_choices)).toContain('went back');
  });
});
