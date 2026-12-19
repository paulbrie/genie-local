-- The Claude connector, step 2 (src/lib/mcp/threads.ts, store.ts; src/lib/chief/chat-store.ts): the owner reads and
-- answers the Chief of Staff's threads and opens tasks from the Claude app. Additive: one nullable column on
-- chief_messages and one new table, read and written only with SQL; none of it declared in schema.ts. The column is
-- read through to_jsonb(m), so this build runs on a database before it (the connector's thread tools say "not ready",
-- step 1's tools and the page work as before) and a build before it runs on one after (it never writes the column).
-- 0051 is another change's.
--
-- Where a person's message came from: null (the page), or 'claude_connector' (dictated or typed in the Claude app,
-- posted through the connector as its owner). The page marks it, and `cos -- chat read` says it under the standing.
ALTER TABLE "chief_messages" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "chief_messages" ADD CONSTRAINT "chief_messages_via" CHECK ("chief_messages"."via" is null or ("chief_messages"."via" in ('claude_connector') and "chief_messages"."author" = 'user'));--> statement-breakpoint
-- A task opened through the connector (create_task): a thread with the Chief of Staff (design option B), which
-- list_recent_tasks lists. The token and its family that opened it, for the audit's sake (never a token itself).
CREATE TABLE "mcp_tasks" (
	"thread_id" integer PRIMARY KEY NOT NULL,
	"project" text,
	"token_id" integer,
	"family" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_tasks" ADD CONSTRAINT "mcp_tasks_thread_id_chief_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chief_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_tasks_created_idx" ON "mcp_tasks" USING btree ("created_at");
