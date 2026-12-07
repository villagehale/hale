import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { families } from './families.js';

/**
 * One emergency contact for registration forms. The phone is ciphertext
 * (AES-256-GCM under APP_ENCRYPTION_KEY). The name is not written to audit
 * or logs.
 */
export const familyEmergencyContacts = pgTable('family_emergency_contacts', {
  familyId: uuid('family_id')
    .primaryKey()
    .references(() => families.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  phoneEncrypted: text('phone_encrypted').notNull(),
  relationship: text('relationship').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
