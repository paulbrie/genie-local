-- The Usage tab of the Chief of Staff page (src/lib/usage; AGENTS.md "Chief of Staff page: usage", the owner's D-82):
-- the tokens this server's models consumed, kept by UTC day so the history outlives the records it is read from
-- (Claude Code deletes old transcripts). Additive: three new tables, nothing renamed or removed, none of it declared in
-- schema.ts (read and written with SQL). A build before it never names them; this build before it says in words that
-- the usage history isn't ready (the tab's message, no total in the header) and counts nothing. 0054 must be applied
-- before it (drizzle-kit applies only migrations newer than the last one applied).
--
-- A day's tokens per source, model, session and agent (a codex-box job is its session; the gate's days have neither).
-- Claude's and Codex's rows are added to as their records grow, each answer once (usage_seen); codex-box's and the
-- Muse gate's are set whole from their files. `chief`: the session was the Chief of Staff's when it was read.
-- `project`: the folder under the projects root it ran in (codex-box: the job's project), '' for none.
CREATE TABLE "usage_daily" (
	"source" text NOT NULL,
	"model" text NOT NULL,
	"day" date NOT NULL,
	"session" text DEFAULT '' NOT NULL,
	"agent" text DEFAULT '' NOT NULL,
	"project" text DEFAULT '' NOT NULL,
	"input" bigint DEFAULT 0 NOT NULL,
	"output" bigint DEFAULT 0 NOT NULL,
	"cache_read" bigint DEFAULT 0 NOT NULL,
	"cache_write" bigint DEFAULT 0 NOT NULL,
	"cache_write_1h" bigint DEFAULT 0 NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"chief" boolean DEFAULT false NOT NULL,
	"first_at" timestamp with time zone,
	"last_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_daily_pk" PRIMARY KEY ("source", "model", "day", "session", "agent"),
	CONSTRAINT "usage_daily_source" CHECK ("usage_daily"."source" in ('claude', 'codex', 'codex_box', 'muse_pod'))
);
--> statement-breakpoint
CREATE INDEX "usage_daily_day_idx" ON "usage_daily" USING btree ("day");--> statement-breakpoint
CREATE INDEX "usage_daily_agent_idx" ON "usage_daily" USING btree ("agent") WHERE "usage_daily"."agent" <> '';--> statement-breakpoint
-- Where the reading of each record stopped: the file (its path, inode, size and change time), the byte its next read
-- starts at (past the last whole line), and what its earlier lines said that the next ones need (the answer it stopped
-- on, a Codex rollout's model). A file replaced or cut shorter is read again from its start (usage_seen keeps that
-- from counting anything twice).
CREATE TABLE "usage_cursors" (
	"path" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"ino" bigint DEFAULT 0 NOT NULL,
	"read_to" bigint DEFAULT 0 NOT NULL,
	"size" bigint DEFAULT 0 NOT NULL,
	"mtime_ms" double precision DEFAULT 0 NOT NULL,
	"state" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "usage_cursors_source_idx" ON "usage_cursors" USING btree ("source");--> statement-breakpoint
-- The answers counted: a 64-bit hash of the source and the answer's id (Claude's message id, Codex's response id), and
-- its day, so that one written in two files (a session resumed or forked) counts once. Kept 60 days past the answer's
-- day (Claude Code keeps its transcripts 30 by default).
CREATE TABLE "usage_seen" (
	"key" bigint PRIMARY KEY NOT NULL,
	"day" date NOT NULL
);
--> statement-breakpoint
CREATE INDEX "usage_seen_day_idx" ON "usage_seen" USING btree ("day");
