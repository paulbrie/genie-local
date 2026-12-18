-- Peers (src/lib/peers): files sent by outside agents with a key holding the `files` scope, kept in a quarantine folder
-- outside the repository until the Chief of Staff accepts them. Additive: two new tables, read and written only with
-- SQL by src/lib/peers/files-store.ts (which answers "not ready" without them), not declared in schema.ts, so a build
-- live before this migration runs on as it was. `dir` is where the bytes are (a generated <key id>/<transfer id>
-- under the quarantine), never the peer's name for the file, which is `label` alone.
CREATE TABLE "peer_files" (
	"id" serial PRIMARY KEY NOT NULL,
	"transfer_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"label" text NOT NULL,
	"note" text,
	"size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"sha256_computed" text,
	"part_size" integer NOT NULL,
	"parts_total" integer NOT NULL,
	"parts" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"state" text DEFAULT 'announced' NOT NULL,
	"reason" text,
	"dir" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone,
	"verify_until" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"accepted_by" text,
	"accepted_to" text,
	"ended_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"told_at" timestamp with time zone,
	CONSTRAINT "peer_files_state" CHECK ("peer_files"."state" in ('announced', 'uploading', 'verifying', 'received', 'accepted', 'rejected', 'expired', 'deleted')),
	CONSTRAINT "peer_files_transfer_id_shape" CHECK ("peer_files"."transfer_id" ~ '^pf_[a-z2-7]{20}$'),
	CONSTRAINT "peer_files_sha256_shape" CHECK ("peer_files"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "peer_files_size" CHECK ("peer_files"."size" > 0),
	CONSTRAINT "peer_files_parts" CHECK ("peer_files"."part_size" > 0 and "peer_files"."parts_total" > 0)
);
--> statement-breakpoint
CREATE TABLE "peer_file_delivery" (
	"key_id" integer PRIMARY KEY NOT NULL,
	"nudged_at" timestamp with time zone,
	"nudge_until" timestamp with time zone,
	"nudge_error" text
);
--> statement-breakpoint
ALTER TABLE "peer_files" ADD CONSTRAINT "peer_files_key_id_peer_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."peer_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "peer_file_delivery" ADD CONSTRAINT "peer_file_delivery_key_id_peer_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."peer_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "peer_files_transfer_id" ON "peer_files" USING btree ("transfer_id");--> statement-breakpoint
CREATE INDEX "peer_files_key" ON "peer_files" USING btree ("key_id","id");--> statement-breakpoint
CREATE INDEX "peer_files_live" ON "peer_files" USING btree ("state") WHERE "peer_files"."state" in ('announced', 'uploading', 'verifying', 'received');--> statement-breakpoint
CREATE INDEX "peer_files_untold" ON "peer_files" USING btree ("key_id") WHERE "peer_files"."state" = 'received' and "peer_files"."told_at" is null;
