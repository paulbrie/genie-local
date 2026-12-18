-- The Chief of Staff's decisions (src/lib/chief): what it asks the owner before it acts, the answers given on the
-- /chief page, what was done after. Additive: three new tables and one column with a default, read and written only
-- with SQL (src/lib/chief/store.ts, which answers "not ready" without them), none of it declared in schema.ts, so a
-- build live before this migration runs on as it was.
CREATE TABLE "chief_decisions" (
	"id" serial PRIMARY KEY NOT NULL,
	"dedupe_key" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"context" text,
	"if_yes" text,
	"if_no" text,
	"checked" text,
	"not_checked" text,
	"risk" text,
	"waiting_on" text,
	"project" text,
	"ticket" integer,
	"subject" text,
	"options" text[] DEFAULT '{}'::text[] NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"snoozed_until" timestamp with time zone,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"times_asked" integer DEFAULT 1 NOT NULL,
	"asked_by" text,
	"answer_option" text,
	"answer_comment" text,
	"answered_by_user_id" integer,
	"answered_by_name" text,
	"answered_by_subject" text,
	"answered_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"withdrawn_why" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chief_decisions_kind" CHECK ("chief_decisions"."kind" in ('push', 'deploy', 'send_email', 'key', 'delete', 'server_setting', 'spend', 'start_worker', 'close_ticket', 'other')),
	CONSTRAINT "chief_decisions_state" CHECK ("chief_decisions"."state" in ('open', 'answered', 'done', 'failed', 'withdrawn')),
	CONSTRAINT "chief_decisions_answer" CHECK (("chief_decisions"."state" = 'open') = ("chief_decisions"."answered_at" is null) or "chief_decisions"."state" = 'withdrawn'),
	CONSTRAINT "chief_decisions_times" CHECK ("chief_decisions"."times_asked" >= 1)
);
--> statement-breakpoint
CREATE TABLE "chief_decision_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"decision_id" integer NOT NULL,
	"type" text NOT NULL,
	"option" text,
	"body" text,
	"outcome" text,
	"ref" text,
	"until" timestamp with time zone,
	"by_subject" text,
	"by_user_id" integer,
	"by_name" text,
	"told_at" timestamp with time zone,
	"acked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chief_decision_events_type" CHECK ("chief_decision_events"."type" in ('opened', 'merged', 'answer', 'question', 'later', 'outcome', 'withdrawn')),
	CONSTRAINT "chief_decision_events_outcome" CHECK ("chief_decision_events"."outcome" is null or "chief_decision_events"."outcome" in ('committed', 'pushed', 'deployed', 'sent', 'started', 'closed', 'deleted', 'changed', 'done', 'failed', 'note'))
);
--> statement-breakpoint
CREATE TABLE "chief_delivery" (
	"channel" text PRIMARY KEY NOT NULL,
	"nudged_at" timestamp with time zone,
	"nudge_until" timestamp with time zone,
	"nudge_error" text,
	"error_at" timestamp with time zone
);
--> statement-breakpoint
INSERT INTO "chief_delivery" ("channel") VALUES ('decisions');--> statement-breakpoint
ALTER TABLE "chief_decision_events" ADD CONSTRAINT "chief_decision_events_decision_id_chief_decisions_id_fk" FOREIGN KEY ("decision_id") REFERENCES "public"."chief_decisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chief_decisions_live_key" ON "chief_decisions" USING btree ("dedupe_key") WHERE "chief_decisions"."state" in ('open', 'answered');--> statement-breakpoint
CREATE INDEX "chief_decisions_state" ON "chief_decisions" USING btree ("state","id");--> statement-breakpoint
CREATE INDEX "chief_decision_events_decision" ON "chief_decision_events" USING btree ("decision_id","id");--> statement-breakpoint
CREATE INDEX "chief_decision_events_untold" ON "chief_decision_events" USING btree ("id") WHERE "chief_decision_events"."type" in ('answer', 'question') and "chief_decision_events"."told_at" is null;--> statement-breakpoint
CREATE INDEX "chief_decision_events_unacked" ON "chief_decision_events" USING btree ("decision_id") WHERE "chief_decision_events"."type" in ('answer', 'question') and "chief_decision_events"."acked_at" is null;--> statement-breakpoint
CREATE INDEX "chief_decision_events_outcomes" ON "chief_decision_events" USING btree ("created_at") WHERE "chief_decision_events"."type" = 'outcome';--> statement-breakpoint
-- Who may answer: the server's admins. Every user is one today (the admin had no roles), so the ones there now stay
-- admins; a user added from now on is a member (sees the decisions, can't answer them) until an admin says otherwise.
ALTER TABLE "admin_users" ADD COLUMN "role" text DEFAULT 'admin' NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_users" ALTER COLUMN "role" SET DEFAULT 'member';--> statement-breakpoint
ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_role" CHECK ("admin_users"."role" in ('admin', 'member'));
