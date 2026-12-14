/**
 * A burst is one turn.
 *
 * Each Linq text is its own job. This reads the unfinished ones for the same
 * phone. One text is the turn and is not held. A preview text with no link
 * holds for the burst window, so a link that arrives in that window is this
 * turn and the reply is the offer. Two or more that are still arriving wait
 * until a second of quiet, never longer than a few seconds. The turn speaks
 * once, with every body whose claim it won.
 */

import { type Database, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import { finishLinqIntakeEvent } from '~/lib/channel/linq/intake-event';
import { parseLinqWebhook } from '~/lib/channel/linq/payload';
import { LINQ_WEBHOOK_VERSION } from '~/lib/channel/linq/signature';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';
import { httpsPagesIn } from '~/lib/format/link-shape';
import { claimIntakeTurn } from './turn-claim';

const QUIET_MS = 1_000;
const MAX_HOLD_MS = 4_000;
const POLL_MS = 400;

interface PendingText {
  providerId: string;
  text: string;
  createdAt: number;
  chatId: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function pendingTexts(database: Database, phoneHash: string): Promise<PendingText[] | null> {
  try {
    const rows = await database
      .select({
        providerMessageId: schema.linqInboundEvents.providerMessageId,
        bodyEncrypted: schema.linqInboundEvents.bodyEncrypted,
        createdAt: schema.linqInboundEvents.createdAt,
        finishedAt: schema.linqInboundEvents.finishedAt,
        senderPhoneHash: schema.linqInboundEvents.senderPhoneHash,
      })
      .from(schema.linqInboundEvents)
      .where(
        and(
          eq(schema.linqInboundEvents.senderPhoneHash, phoneHash),
          isNull(schema.linqInboundEvents.finishedAt),
        ),
      );
    const texts: PendingText[] = [];
    for (const row of rows) {
      if (row.senderPhoneHash !== phoneHash || row.finishedAt != null) continue;
      if (!row.bodyEncrypted || !row.providerMessageId) continue;
      let parsed: ReturnType<typeof parseLinqWebhook>;
      try {
        parsed = parseLinqWebhook(JSON.parse(decryptString(row.bodyEncrypted)), row.createdAt);
      } catch {
        continue;
      }
      if (parsed.kind !== 'message') continue;
      const text = parsed.message.text.trim();
      if (!text) continue;
      const created =
        row.createdAt instanceof Date ? row.createdAt.getTime() : Date.parse(String(row.createdAt));
      texts.push({
        providerId: row.providerMessageId,
        text,
        createdAt: Number.isNaN(created) ? Date.now() : created,
        chatId: parsed.message.chatId,
      });
    }
    return texts;
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: burst read failed',
    );
    return null;
  }
}

/**
 * Joins the other unfinished texts for this phone onto `inbound.body` and
 * returns the provider ids this turn claimed. The turn's own id is not in
 * the list. A database with no Linq rows returns immediately.
 */
export async function foldIntakeBurst(
  database: Database,
  inbound: { body: string; providerId: string; chatId?: string },
  phoneHash: string,
  at: Date,
): Promise<string[]> {
  const started = performance.now();
  let rows = await pendingTexts(database, phoneHash);
  if (!rows || rows.length === 0) return [];
  // One text is the turn. Waiting on it makes every reply late, and a
  // conversation of several texts then blows a short test. A burst is two or
  // more that are still arriving. A preview text with no link holds until a
  // link lands or the burst window ends, so the link is read before the reply.
  // A Linq job already sees both rows when they landed before it started.
  if (
    rows.length === 1 &&
    inbound.providerId.startsWith('preview-inbound-') &&
    httpsPagesIn(rows[0]?.text ?? '').length === 0
  ) {
    const holdStart = performance.now();
    const oldest = rows[0]?.createdAt ?? Date.now();
    const already = Math.max(0, Date.now() - oldest);
    const ceiling = Math.max(0, MAX_HOLD_MS - already);
    while (performance.now() - holdStart < ceiling) {
      const joined = rows.map((row) => row.text).join('\n');
      if (rows.length >= 2 || httpsPagesIn(joined).length > 0) break;
      const wait = Math.min(POLL_MS, ceiling - (performance.now() - holdStart));
      if (wait <= 0) break;
      await sleep(wait);
      const again = await pendingTexts(database, phoneHash);
      if (!again || again.length === 0) break;
      rows = again;
    }
  }
  if (rows.length >= 2) {
    // The hold is real time. A test that freezes Date.now() would otherwise
    // spin here, because the newest row never becomes a second old.
    const holdStart = performance.now();
    while (performance.now() - holdStart < MAX_HOLD_MS) {
      const newest = rows.reduce((max, row) => Math.max(max, row.createdAt), 0);
      const age = Date.now() - newest;
      if (age >= QUIET_MS || age < 0) break;
      const wait = Math.min(POLL_MS, QUIET_MS - age, MAX_HOLD_MS - (performance.now() - holdStart));
      if (wait <= 0) break;
      await sleep(wait);
      const again = await pendingTexts(database, phoneHash);
      if (again && again.length > 0) rows = again;
    }
  }
  return claimFold(database, inbound, rows, at, Math.round(performance.now() - started));
}

async function claimFold(
  database: Database,
  inbound: { body: string; providerId: string; chatId?: string },
  rows: readonly PendingText[],
  at: Date,
  waitedMs: number,
): Promise<string[]> {
  const ordered = [...rows].sort((left, right) => left.createdAt - right.createdAt);
  const parts: string[] = [];
  const claimed: string[] = [];
  let sawSelf = false;
  for (const row of ordered) {
    if (inbound.chatId && row.chatId && row.chatId !== inbound.chatId) continue;
    if (row.providerId === inbound.providerId) {
      sawSelf = true;
      parts.push(row.text);
      continue;
    }
    if (!(await claimIntakeTurn(database, row.providerId, at))) continue;
    claimed.push(row.providerId);
    parts.push(row.text);
  }
  if (!sawSelf && inbound.body.trim()) parts.unshift(inbound.body.trim());
  if (parts.length > 0) inbound.body = parts.join('\n');
  console.info({ folded: parts.length, claimed: claimed.length, waitedMs }, 'intake: burst fold');
  return claimed;
}

/**
 * Preview has no Linq webhook. The row lets a text and the link after it fold
 * into one turn. A failure is logged and the turn still runs (rule #11).
 */
export async function rememberBurstText(
  database: Database,
  input: { from: string; text: string; providerId: string },
): Promise<void> {
  try {
    const phone = normalizePhoneE164(input.from) ?? input.from;
    const phoneHash = phoneBlindIndex(phone);
    const payload = {
      webhook_version: LINQ_WEBHOOK_VERSION,
      event_type: 'message.received',
      data: {
        id: input.providerId,
        direction: 'inbound',
        sender_handle: { handle: phone, is_me: false },
        chat: { id: `preview-${phoneHash.slice(0, 16)}`, is_group: false },
        parts: [{ type: 'text', value: input.text }],
        sent_at: new Date().toISOString(),
      },
    };
    await database
      .insert(schema.linqInboundEvents)
      .values({
        eventId: input.providerId,
        providerMessageId: input.providerId,
        senderPhoneHash: phoneHash,
        bodyEncrypted: encryptString(JSON.stringify(payload)),
      })
      .onConflictDoNothing({ target: schema.linqInboundEvents.eventId });
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: burst text not stored',
    );
  }
}

/** Clears the preview burst row once the turn has the text. */
export async function finishBurstText(
  database: Database,
  providerId: string,
  at: Date,
): Promise<void> {
  await finishLinqIntakeEvent(database, providerId, at).catch((err: unknown) => {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: burst text not finished',
    );
  });
}
