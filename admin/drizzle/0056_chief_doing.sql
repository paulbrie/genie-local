-- What a working thread is doing now, in one line Muse writes (the owner, 2026-12-20; src/lib/chief/doing-*.ts, AGENTS.md
-- "Chief of Staff page: what a working thread is doing"): the line kept, so a restart asks nothing again and two
-- admins (the live one and a dev instance on the same database) never ask twice; the calls of each UTC day, for the
-- daily cap. Additive: two new tables, nothing renamed or removed, none of it declared in schema.ts (read and written
-- with SQL). A build before it never names them; this build before it asks Muse nothing and the page shows the latest
-- staff line instead (the fallback). 0055 must be applied before it (drizzle-kit applies only migrations newer than the
-- last one applied).
--
-- A thread's row: `hash`, the material (its title, where it stands, its staff lines, the chief's latest messages: a
-- 53-bit hash, never the text) last asked about, `tried_at` when (the database's clock: at most once every 3 minutes,
-- whichever admin asks) and `outcome`; `seen_hash`, the material as the refresher last saw it (Muse's line is current
-- while `line_hash` is that); `line`, Muse's last line that passed the check (90 characters at most), `line_hash` the
-- material it was written from, `made_at` when. `why`: what was wrong with the last call or answer, in a word or a
-- sentence of the admin's own (never Muse's text, never what muse printed on its error stream).
CREATE TABLE "chief_doing" (
	"thread_id" integer PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"seen_hash" text,
	"tried_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text NOT NULL,
	"why" text,
	"line" text,
	"line_hash" text,
	"made_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chief_doing_outcome" CHECK ("chief_doing"."outcome" in ('asking', 'ok', 'refused', 'invalid', 'failed', 'timeout', 'budget')),
	CONSTRAINT "chief_doing_line" CHECK (char_length("chief_doing"."line") <= 90)
);
--> statement-breakpoint
ALTER TABLE "chief_doing" ADD CONSTRAINT "chief_doing_thread_id_chief_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chief_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The calls of a UTC day, all threads together (counted before each call, under the cap: CHIEF_DOING_DAILY, else 300),
-- and the tokens muse said each used (its ledger, `jobs/chief-doing-<day>.json`, has them too).
CREATE TABLE "chief_doing_days" (
	"day" date PRIMARY KEY NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"tokens_in" bigint DEFAULT 0 NOT NULL,
	"tokens_out" bigint DEFAULT 0 NOT NULL
);
