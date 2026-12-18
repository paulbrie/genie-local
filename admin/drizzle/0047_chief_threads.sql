-- The Chief of Staff page, step 2: the main chat and the threads (src/lib/chief/chat-store.ts). Additive: four new
-- tables and one nullable column on chief_decisions, read and written only with SQL; none of it declared in schema.ts.
-- The column is read through to_jsonb(d), so step 1's build and this one run on a database before or after it, and
-- this build answers "not ready" for the chat and threads before it while its decisions work as before.
CREATE TABLE "chief_threads" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"project" text,
	"ticket" integer,
	"summary" text,
	"summary_at" timestamp with time zone,
	"state" text DEFAULT 'working' NOT NULL,
	"state_at" timestamp with time zone DEFAULT now() NOT NULL,
	"origin" text DEFAULT 'chief' NOT NULL,
	"from_message_id" integer,
	"created_by_subject" text,
	"created_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_how" text,
	"closed_by_name" text,
	CONSTRAINT "chief_threads_state" CHECK ("chief_threads"."state" in ('working', 'needs_you', 'done')),
	CONSTRAINT "chief_threads_origin" CHECK ("chief_threads"."origin" in ('chief', 'user', 'ticket', 'mail', 'peer')),
	CONSTRAINT "chief_threads_closed" CHECK (("chief_threads"."closed_at" is null) = ("chief_threads"."closed_how" is null)),
	CONSTRAINT "chief_threads_closed_how" CHECK ("chief_threads"."closed_how" is null or "chief_threads"."closed_how" in ('auto', 'admin', 'chief'))
);
--> statement-breakpoint
CREATE TABLE "chief_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"thread_id" integer,
	"author" text NOT NULL,
	"kind" text DEFAULT 'text' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"by_subject" text,
	"by_user_id" integer,
	"by_name" text,
	"by_admin" boolean,
	"ref_thread_id" integer,
	"ref_message_id" integer,
	"client_key" text,
	"told_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"answered_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chief_messages_author" CHECK ("chief_messages"."author" in ('user', 'chief', 'system')),
	CONSTRAINT "chief_messages_kind" CHECK ("chief_messages"."kind" in ('text', 'pointer', 'split', 'event'))
);
--> statement-breakpoint
CREATE TABLE "chief_thread_workers" (
	"id" serial PRIMARY KEY NOT NULL,
	"thread_id" integer NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"note" text,
	-- the chief's sub-agent it is (the id its Agent tool gave), so the page's team counts it once
	"agent_id" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chief_thread_workers_state" CHECK ("chief_thread_workers"."state" in ('running', 'waiting', 'finished', 'failed'))
);
--> statement-breakpoint
-- When each person last looked at a thread (thread_id 0: the main chat), for the rail's "changed since you looked".
CREATE TABLE "chief_thread_seen" (
	"subject" text NOT NULL,
	"thread_id" integer NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chief_thread_seen_pk" PRIMARY KEY("subject", "thread_id")
);
--> statement-breakpoint
ALTER TABLE "chief_messages" ADD CONSTRAINT "chief_messages_thread_id_chief_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chief_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chief_thread_workers" ADD CONSTRAINT "chief_thread_workers_thread_id_chief_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chief_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chief_thread_workers_name" ON "chief_thread_workers" USING btree ("thread_id", "name");--> statement-breakpoint
CREATE INDEX "chief_messages_stream" ON "chief_messages" USING btree ("thread_id", "id");--> statement-breakpoint
CREATE UNIQUE INDEX "chief_messages_client_key" ON "chief_messages" USING btree ("by_subject", "client_key") WHERE "chief_messages"."client_key" is not null;--> statement-breakpoint
CREATE INDEX "chief_messages_untold" ON "chief_messages" USING btree ("id") WHERE "chief_messages"."author" = 'user' and "chief_messages"."told_at" is null;--> statement-breakpoint
CREATE INDEX "chief_messages_unread" ON "chief_messages" USING btree ("id") WHERE "chief_messages"."author" = 'user' and "chief_messages"."read_at" is null;--> statement-breakpoint
CREATE INDEX "chief_messages_by" ON "chief_messages" USING btree ("by_subject", "created_at") WHERE "chief_messages"."author" = 'user';--> statement-breakpoint
CREATE INDEX "chief_threads_from" ON "chief_threads" USING btree ("from_message_id") WHERE "chief_threads"."from_message_id" is not null;--> statement-breakpoint
CREATE INDEX "chief_threads_open" ON "chief_threads" USING btree ("id") WHERE "chief_threads"."closed_at" is null;--> statement-breakpoint
-- A decision may belong to a thread (cos decide open --thread). Nullable, no default: step 1's queries name their
-- columns, and this build reads it as to_jsonb(d)->>'thread_id', null on a database before this migration.
ALTER TABLE "chief_decisions" ADD COLUMN "thread_id" integer;--> statement-breakpoint
ALTER TABLE "chief_decisions" ADD CONSTRAINT "chief_decisions_thread_id_chief_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chief_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chief_decisions_thread" ON "chief_decisions" USING btree ("thread_id") WHERE "chief_decisions"."thread_id" is not null;
