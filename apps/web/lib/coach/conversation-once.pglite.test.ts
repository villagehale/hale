import { schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendMessage, resolveOrCreateNoteConversation } from '~/lib/coach/conversation';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

async function thread(name: string): Promise<string> {
  const family = await seedFamily(db.database, name);
  const key = channelSmsNoteKey(family.parentUserId);
  return resolveOrCreateNoteConversation(family.familyId, key, db.database);
}

async function contents(conversationId: string): Promise<string[]> {
  const rows = await db.database
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .where(eq(schema.messages.conversationId, conversationId))
    .orderBy(asc(schema.messages.createdAt));
  return rows.map((row) => row.content);
}

const SOURCE: schema.MessageSource = { kind: 'read_email' };

const scope = (providerMessageId: string) => ({ childId: null, topic: null, providerMessageId });

describe('a text with its own provider id is in its thread once (VIL-821)', () => {
  it('written again, it is the row that is there', async () => {
    const id = await thread('Written Twice');
    const first = await appendMessage(id, 'user', 'swim at 4', db.database, scope('prov-once-1'));
    const again = await appendMessage(id, 'user', 'swim at 4', db.database, scope('prov-once-1'));
    expect(again).toBe(first);
    expect(await contents(id)).toEqual(['swim at 4']);
  });

  it('written again with what it was about, it is the row that is there', async () => {
    const id = await thread('Written Twice With A Source');
    const about = { ...scope('prov-once-7'), source: SOURCE };
    const first = await appendMessage(id, 'assistant', 'picture day', db.database, about);
    const again = await appendMessage(id, 'assistant', 'picture day', db.database, about);
    expect(again).toBe(first);
    const rows = await db.database
      .select({ source: schema.messages.source })
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, id));
    expect(rows).toEqual([{ source: SOURCE }]);
  });

  it('written again inside a transaction, the transaction goes on', async () => {
    const id = await thread('Written Twice In One');
    const first = await appendMessage(id, 'user', 'swim at 4', db.database, scope('prov-once-2'));
    const [again, next] = await db.database.transaction(async (tx) => [
      await appendMessage(id, 'user', 'swim at 4', tx, scope('prov-once-2')),
      await appendMessage(id, 'user', 'and a snack', tx, scope('prov-once-3')),
    ]);
    expect(again).toBe(first);
    expect(next).not.toBe(first);
    expect(await contents(id)).toEqual(['swim at 4', 'and a snack']);
  });

  it('is refused in another thread, and as Hale’s own bubble', async () => {
    const mine = await thread('Mine');
    const theirs = await thread('Theirs');
    await appendMessage(mine, 'user', 'swim at 4', db.database, scope('prov-once-4'));
    const elsewhere = 'that provider message id is another row';
    await expect(
      appendMessage(theirs, 'user', 'swim at 4', db.database, scope('prov-once-4')),
    ).rejects.toThrow(elsewhere);
    await expect(
      appendMessage(mine, 'assistant', 'swim at 4', db.database, scope('prov-once-4')),
    ).rejects.toThrow(elsewhere);
    expect(await contents(theirs)).toEqual([]);
    expect(await contents(mine)).toEqual(['swim at 4']);
  });

  it('control: two texts with the same words and their own ids are two rows, and so are two with none', async () => {
    const id = await thread('Said Twice');
    await appendMessage(id, 'user', 'yes', db.database, scope('prov-once-5'));
    await appendMessage(id, 'user', 'yes', db.database, scope('prov-once-6'));
    await appendMessage(id, 'user', 'yes', db.database);
    await appendMessage(id, 'user', 'yes', db.database);
    expect(await contents(id)).toEqual(['yes', 'yes', 'yes', 'yes']);
  });
});
