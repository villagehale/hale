-- Auto-signup memory. The parent says yes and taps to pay. Hale fills a
-- registration from what the family already stored, and keeps an answer it
-- had to ask once. Street is for that form only: it is not a discovery grain
-- and it is not logged. Emergency phone is ciphertext. Medical and allergy
-- notes stay null until the parent has been asked; an empty string is "none".
--
-- Additive (rule #9). Re-runnable: IF NOT EXISTS, and the consent check is
-- dropped and re-added. Reversible:
--   ALTER TABLE authorized_signup_consents DROP CONSTRAINT IF EXISTS authorized_signup_consents_fields_chk;
--   ALTER TABLE authorized_signup_offers DROP COLUMN IF EXISTS auto_registration;
--   DROP TABLE IF EXISTS family_emergency_contacts;
--   ALTER TABLE families DROP COLUMN IF EXISTS street_address, DROP COLUMN IF EXISTS parent_phone_encrypted, DROP COLUMN IF EXISTS activity_waiver_accepted;
--   ALTER TABLE children DROP COLUMN IF EXISTS medical_notes, DROP COLUMN IF EXISTS allergy_notes;
ALTER TABLE "families" ADD COLUMN IF NOT EXISTS "street_address" text;
ALTER TABLE "families" ADD COLUMN IF NOT EXISTS "parent_phone_encrypted" text;
ALTER TABLE "families" ADD COLUMN IF NOT EXISTS "activity_waiver_accepted" boolean;
ALTER TABLE "children" ADD COLUMN IF NOT EXISTS "medical_notes" text;
ALTER TABLE "children" ADD COLUMN IF NOT EXISTS "allergy_notes" text;
ALTER TABLE "authorized_signup_offers" ADD COLUMN IF NOT EXISTS "auto_registration" jsonb;

CREATE TABLE IF NOT EXISTS "family_emergency_contacts" (
  "family_id" uuid PRIMARY KEY REFERENCES "families"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "phone_encrypted" text NOT NULL,
  "relationship" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE "family_emergency_contacts" ENABLE ROW LEVEL SECURITY;

-- Keep this list in step with SHAREABLE_SIGNUP_FIELDS in apps/web/lib/signup/consent.ts.
ALTER TABLE "authorized_signup_consents" DROP CONSTRAINT IF EXISTS "authorized_signup_consents_fields_chk";
ALTER TABLE "authorized_signup_consents" ADD CONSTRAINT "authorized_signup_consents_fields_chk" CHECK (
  "fields_allowed" <@ ARRAY[
    'child_first_name',
    'child_last_name',
    'child_dob',
    'parent_first_name',
    'parent_email',
    'parent_phone',
    'street_address',
    'emergency_contact',
    'medical_notes',
    'allergy_notes',
    'waiver',
    'postal_code',
    'session',
    'visit_date',
    'party_size',
    'seating_note'
  ]::text[]
);
