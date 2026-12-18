-- The Chief of Staff page, step 3: pictures and videos in the chat (src/lib/chief/attach-store.ts). Additive: one new
-- table, read and written only with SQL, not declared in schema.ts. A build before it never names it; this build on a
-- database before it shows messages without attachments and answers "not ready" to an upload or an --attach.
-- The bytes are in a store on disk (attach-disk.ts) under public_id; no path is kept here: it is made from the id.
CREATE TABLE "chief_attachments" (
	"id" serial PRIMARY KEY NOT NULL,
	"public_id" text NOT NULL,
	"message_id" integer,
	"position" integer DEFAULT 0 NOT NULL,
	"origin" text NOT NULL,
	"by_subject" text,
	"by_user_id" integer,
	"by_name" text,
	"by_admin" boolean,
	"label" text NOT NULL,
	"kind" text,
	"mime" text,
	"ext" text,
	"size" bigint NOT NULL,
	"sha256" text,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"state" text DEFAULT 'uploading' NOT NULL,
	"part_size" integer,
	"parts_total" integer,
	"parts" integer[] DEFAULT '{}' NOT NULL,
	"removed_why" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	CONSTRAINT "chief_attachments_origin" CHECK ("chief_attachments"."origin" in ('chief', 'user')),
	CONSTRAINT "chief_attachments_state" CHECK ("chief_attachments"."state" in ('uploading', 'ready', 'removed')),
	CONSTRAINT "chief_attachments_kind" CHECK ("chief_attachments"."kind" is null or "chief_attachments"."kind" in ('image', 'video')),
	CONSTRAINT "chief_attachments_public_id" CHECK ("chief_attachments"."public_id" ~ '^ca_[a-z2-7]{20}$'),
	CONSTRAINT "chief_attachments_ext" CHECK ("chief_attachments"."ext" is null or "chief_attachments"."ext" in ('png', 'jpg', 'gif', 'webp', 'avif', 'mp4', 'webm', 'mov')),
	CONSTRAINT "chief_attachments_ready" CHECK ("chief_attachments"."state" <> 'ready' or ("chief_attachments"."kind" is not null and "chief_attachments"."mime" is not null and "chief_attachments"."ext" is not null and "chief_attachments"."sha256" is not null))
);
--> statement-breakpoint
ALTER TABLE "chief_attachments" ADD CONSTRAINT "chief_attachments_message_id_chief_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."chief_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chief_attachments_public" ON "chief_attachments" USING btree ("public_id");--> statement-breakpoint
CREATE INDEX "chief_attachments_message" ON "chief_attachments" USING btree ("message_id", "position") WHERE "chief_attachments"."message_id" is not null;--> statement-breakpoint
CREATE INDEX "chief_attachments_kept" ON "chief_attachments" USING btree ("state", "created_at") WHERE "chief_attachments"."state" <> 'removed';--> statement-breakpoint
CREATE INDEX "chief_attachments_by" ON "chief_attachments" USING btree ("by_subject", "created_at") WHERE "chief_attachments"."origin" = 'user';
