import { type Database, schema } from '@hale/db';
import { and, desc, eq, ne } from 'drizzle-orm';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { type DobReader, createDobReader } from './dob-reader';
import { volunteeredBirthDate } from './exact-birth-date';

/**
 * A birth date the parent already said, stored as exact before an offer reads the age.
 *
 * The reader decides whether a text states this child's full birth date. Code then
 * checks that the date is real and in the past. An exact row is left alone. The
 * write is the same audit as the date Hale asked for (`child_updated`, append-only).
 */

function liveDobReader(): DobReader {
  return createDobReader(() => resolveReplyClient(undefined));
}

const RECENT_TEXTS = 8;

export async function recentInboundBodies(
  database: Database,
  familyId: string,
  parentUserId: string,
): Promise<string[]> {
  const rows = await database
    .select({ body: schema.channelMessages.body })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.parentUserId, parentUserId),
        eq(schema.channelMessages.direction, 'in'),
      ),
    )
    .orderBy(desc(schema.channelMessages.createdAt))
    .limit(RECENT_TEXTS);
  return rows.flatMap((row) => (row.body ? [row.body] : []));
}

async function storeExactDob(
  database: Database,
  input: {
    familyId: string;
    actorUserId: string;
    childId: string;
    date: string;
    now: Date;
  },
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const childIsThisFamilys = and(
      eq(schema.children.id, input.childId),
      eq(schema.children.familyId, input.familyId),
    );
    const [before] = await tx
      .select({
        dateOfBirth: schema.children.dateOfBirth,
        dobPrecision: schema.children.dobPrecision,
      })
      .from(schema.children)
      .where(and(childIsThisFamilys, ne(schema.children.dobPrecision, 'exact')))
      .for('update')
      .limit(1);
    if (!before) return false;
    const after = { dateOfBirth: input.date, dobPrecision: 'exact' as const };
    await tx
      .update(schema.children)
      .set({ ...after, updatedAt: input.now })
      .where(childIsThisFamilys);
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: input.actorUserId,
      actionTaken: 'child_updated',
      targetTable: 'children',
      targetId: input.childId,
      before,
      after,
    });
    return true;
  });
}

/**
 * The newest text the reader accepts, for a child who is not already exact.
 * `texts` is newest first. An empty text is not read. No client stores nothing.
 */
export async function volunteeredDateForChild(
  reader: DobReader,
  child: { name: string | null; dobPrecision: string },
  texts: readonly string[],
  now: Date,
): Promise<string | null> {
  const name = child.name?.trim();
  if (child.dobPrecision === 'exact' || !name) return null;
  for (const text of texts) {
    const body = text.trim();
    if (!body) continue;
    const date = volunteeredBirthDate(
      await reader.read({ text: body, childFirstName: name }),
      body,
      now,
    );
    if (date) return date;
  }
  return null;
}

export async function rememberExactDobForChild(
  database: Database,
  input: {
    familyId: string;
    actorUserId: string;
    child: { id: string; name: string | null; dateOfBirth: string; dobPrecision: string };
    texts: readonly string[];
    now: Date;
    reader?: DobReader;
  },
): Promise<{
  id: string;
  name: string | null;
  dateOfBirth: string;
  dobPrecision: string;
}> {
  const date = await volunteeredDateForChild(
    input.reader ?? liveDobReader(),
    input.child,
    input.texts,
    input.now,
  );
  if (!date) return input.child;
  const wrote = await storeExactDob(database, {
    familyId: input.familyId,
    actorUserId: input.actorUserId,
    childId: input.child.id,
    date,
    now: input.now,
  });
  if (wrote) return { ...input.child, dateOfBirth: date, dobPrecision: 'exact' };
  const [current] = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(
      and(eq(schema.children.id, input.child.id), eq(schema.children.familyId, input.familyId)),
    )
    .limit(1);
  return current ?? input.child;
}

/** This turn's words, for every child in the family who is not already exact. */
export async function rememberVolunteeredBirthDates(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    text: string;
    now: Date;
    reader?: DobReader;
  },
): Promise<number> {
  if (!input.text.trim()) return 0;
  const kids = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(
      and(eq(schema.children.familyId, input.familyId), ne(schema.children.dobPrecision, 'exact')),
    );
  const reader = input.reader ?? liveDobReader();
  let stored = 0;
  for (const kid of kids) {
    const date = await volunteeredDateForChild(reader, kid, [input.text], input.now);
    if (!date) continue;
    const wrote = await storeExactDob(database, {
      familyId: input.familyId,
      actorUserId: input.parentUserId,
      childId: kid.id,
      date,
      now: input.now,
    });
    if (wrote) stored += 1;
  }
  return stored;
}
