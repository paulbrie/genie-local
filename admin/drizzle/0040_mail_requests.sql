CREATE TABLE "mail_audit" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by" text,
	"action" text NOT NULL,
	"detail" text
);
--> statement-breakpoint
CREATE TABLE "mail_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"manager_message_id" text NOT NULL,
	"message_id" text,
	"thread_id" text,
	"from_address" text,
	"portal_user_id" integer,
	"admin_user_id" integer,
	"project_id" integer,
	"task_id" integer,
	"comment_id" integer,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"trial" boolean DEFAULT true NOT NULL,
	"subject" text,
	"text" text,
	"verdict" jsonb,
	"details" jsonb,
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_tries" integer DEFAULT 0 NOT NULL,
	"replies" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"address" text,
	"cursor" text,
	"enabled_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"lease_holder" text,
	"polled_at" timestamp with time zone,
	"last_error" text,
	"error_at" timestamp with time zone,
	"strangers_day" text,
	"strangers_dropped" integer DEFAULT 0 NOT NULL,
	"purged_at" timestamp with time zone,
	"changed_by" text,
	"changed_at" timestamp with time zone,
	CONSTRAINT "mail_settings_one_row" CHECK ("mail_settings"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "mail_requests" ADD CONSTRAINT "mail_requests_portal_user_id_portal_users_id_fk" FOREIGN KEY ("portal_user_id") REFERENCES "public"."portal_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_requests" ADD CONSTRAINT "mail_requests_admin_user_id_admin_users_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_requests" ADD CONSTRAINT "mail_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_requests" ADD CONSTRAINT "mail_requests_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_requests" ADD CONSTRAINT "mail_requests_comment_id_task_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."task_comments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_audit_at" ON "mail_audit" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_requests_manager_message_id_key" ON "mail_requests" USING btree ("manager_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_requests_person_message_id_key" ON "mail_requests" USING btree ("message_id") WHERE "mail_requests"."kind" = 'person';--> statement-breakpoint
CREATE INDEX "mail_requests_received" ON "mail_requests" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "mail_requests_from_received" ON "mail_requests" USING btree ("from_address","received_at");--> statement-breakpoint
CREATE INDEX "mail_requests_thread" ON "mail_requests" USING btree ("thread_id");--> statement-breakpoint
-- By hand (not in schema.ts on purpose, see the comment above mailSettings there): each person's right by email, off.
ALTER TABLE "portal_users" ADD COLUMN "mail_role" text;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "mail_role" text;--> statement-breakpoint
ALTER TABLE "portal_users" ADD CONSTRAINT "portal_users_mail_role_check" CHECK ("mail_role" IS NULL OR "mail_role" IN ('ticket', 'delegate'));--> statement-breakpoint
ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_mail_role_check" CHECK ("mail_role" IS NULL OR "mail_role" IN ('ticket', 'delegate'));--> statement-breakpoint
CREATE UNIQUE INDEX "portal_users_mail_email_uq" ON "portal_users" USING btree ("project_id", lower("email")) WHERE "mail_role" IS NOT NULL AND "revoked_at" IS NULL;--> statement-breakpoint
INSERT INTO "mail_settings" ("id") VALUES (1) ON CONFLICT DO NOTHING;
