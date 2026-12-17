CREATE TABLE "mail_replies" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_id" integer,
	"message_id" text NOT NULL,
	"kind" text NOT NULL,
	"idem_key" text NOT NULL,
	"to_address" text NOT NULL,
	"text" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"tries" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail_work" (
	"request_id" integer PRIMARY KEY NOT NULL,
	"step" text NOT NULL,
	"project_id" integer,
	"task_id" integer,
	"original_id" integer,
	"reason" text,
	"reply_kind" text,
	"reply_to" text,
	"asks" integer DEFAULT 0 NOT NULL,
	"listed" jsonb,
	"sort" jsonb,
	"tries" integer DEFAULT 0 NOT NULL,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_by" text,
	"claimed_until" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail_replies" ADD CONSTRAINT "mail_replies_request_id_mail_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."mail_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_work" ADD CONSTRAINT "mail_work_request_id_mail_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."mail_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mail_replies_idem_key" ON "mail_replies" USING btree ("idem_key");--> statement-breakpoint
CREATE INDEX "mail_replies_to_created" ON "mail_replies" USING btree ("to_address","created_at");--> statement-breakpoint
CREATE INDEX "mail_replies_created" ON "mail_replies" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "mail_replies_request" ON "mail_replies" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "mail_work_due" ON "mail_work" USING btree ("step","next_at");--> statement-breakpoint
-- By hand (not in schema.ts on purpose, see the comment above mailWork there): what reading does with mail. Only log
-- (false, the default: a trial, as before) or create requests and answer, for mail received from act_from on.
ALTER TABLE "mail_settings" ADD COLUMN "act" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "act_from" timestamp with time zone;--> statement-breakpoint
-- By hand too: the IANA time zone a general question's days are counted in (an admin's browser's); null: the server's.
ALTER TABLE "mail_settings" ADD COLUMN "zone" text;
