CREATE TABLE "task_discovery" (
	"task_id" integer PRIMARY KEY NOT NULL,
	"stage" text DEFAULT 'asking' NOT NULL,
	"round" integer DEFAULT 0 NOT NULL,
	"asked" integer DEFAULT 0 NOT NULL,
	"pending" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"decisions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"plan" jsonb,
	"answered_through" integer DEFAULT 0 NOT NULL,
	"busy_until" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task_discovery" ADD CONSTRAINT "task_discovery_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;