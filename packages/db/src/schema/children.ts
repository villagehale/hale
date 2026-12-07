import { date, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { childGenderEnum } from './enums.js';
import { families } from './families.js';

export const children = pgTable(
  'children',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    /** Given / first name. Null when the parent has not given one (VIL-763).
     * A missing name is not a stand-in string. */
    name: text('name'),
    /** Family / last name, collected post-auth in setup. Nullable: optional,
     * and many single-name records predate it. */
    lastName: text('last_name'),
    dateOfBirth: date('date_of_birth').notNull(),
    /** How the date_of_birth was obtained: 'exact' when a parent typed the real
     * date, 'derived' when it was inferred from a stated AGE (the SMS intake path —
     * "she's four" → today − 4y − 6mo, the midpoint of the stated year). Downstream
     * reads must not present a derived DOB as a birthday. Non-null with an 'exact'
     * default so every pre-VIL-237 row keeps its meaning. */
    dobPrecision: text('dob_precision').notNull().default('exact'),
    /** Optional, sensitive (rule #1) gender. Non-null with an explicit
     * 'unspecified' default so a skipped answer is a value, not a SQL null. */
    gender: childGenderEnum('gender').notNull().default('unspecified'),
    biologicalSex: text('biological_sex'),
    /** Private-bucket storage key for an uploaded profile photo, or NULL for the
     * initials fallback. The most sensitive asset class Hale stores (rule #1): the
     * bytes live in the PRIVATE 'family-docs' bucket, never public — this holds only
     * the server-generated key (avatars/{familyId}/{childId}); the viewer reads it
     * through a short-TTL signed URL. One object per child, overwritten in place on
     * replace, so the key is stable and reclaimable by (family, child). */
    avatarPath: text('avatar_path'),
    /** When the photo was last set. The stable key is overwritten in place, so the
     * rendered signed URL carries ?v=<this epoch> as a deterministic cache-buster — a
     * replaced photo can't render stale. Null iff there is no photo. */
    avatarUpdatedAt: timestamp('avatar_updated_at', { withTimezone: true }),
    gestationalWeeks: integer('gestational_weeks'),
    birthWeightG: integer('birth_weight_g'),
    hospitalOfBirth: text('hospital_of_birth'),
    /** Family default parenting style is on the family; overrides per-child go here. */
    parentingStyleOverrides: jsonb('parenting_style_overrides')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    /** Free-text interest tags driving village discovery (e.g. ["swimming", "music"]). */
    interests: jsonb('interests').$type<string[]>().notNull().default([]),
    /**
     * Registration medical note. Null: never asked. Empty string: the parent
     * said there is nothing to enter. Never logged.
     */
    medicalNotes: text('medical_notes'),
    /** Registration allergy note. Same null / empty meaning as medical notes. */
    allergyNotes: text('allergy_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    familyIdx: index('children_family_idx').on(table.familyId),
  }),
);

export type Child = typeof children.$inferSelect;
export type NewChild = typeof children.$inferInsert;
