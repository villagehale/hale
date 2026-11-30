-- VIL-820 · the people a household's erasure left without one, so a later run of the account
-- sweep finds them. Written in the transaction of the household's DELETE, gone in the one
-- that closes the person. The account id, the keyed blind index of each number and three
-- clocks: no number, no name, no family id (rule #1).
-- Additive (rule #9). New table only. Re-runnable: IF NOT EXISTS. Reversible:
--   DROP TABLE IF EXISTS stranded_people;
CREATE TABLE IF NOT EXISTS "stranded_people" (
	"user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"phone_hash" text NOT NULL,
	"let_go_at" timestamp with time zone NOT NULL,
	"asked_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stranded_people_pkey" PRIMARY KEY ("user_id", "phone_hash")
);
--> statement-breakpoint
-- Server-only (no app policy): RLS on, like every table since the frozen legacy list.
ALTER TABLE "stranded_people" ENABLE ROW LEVEL SECURITY;
