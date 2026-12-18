-- Peers (src/lib/peers): outside agents with an API key, a thread each with the Chief of Staff. Additive: two new
-- tables, read and written only by src/lib/peers/store.ts, which answers "not ready" (503) without them.
CREATE TABLE "peer_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"public_id" text NOT NULL,
	"key_hash" text NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"paused" boolean DEFAULT false NOT NULL,
	"nudged_at" timestamp with time zone,
	"nudge_until" timestamp with time zone,
	"nudge_error" text,
	CONSTRAINT "peer_keys_name_shape" CHECK ("peer_keys"."name" ~ '^[a-z0-9-]{2,32}$')
);
--> statement-breakpoint
CREATE TABLE "peer_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"key_id" integer NOT NULL,
	"author" text NOT NULL,
	"body" text NOT NULL,
	"idempotency_key" text,
	"delivered_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "peer_messages_author" CHECK ("peer_messages"."author" in ('peer', 'chief'))
);
--> statement-breakpoint
ALTER TABLE "peer_messages" ADD CONSTRAINT "peer_messages_key_id_peer_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."peer_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "peer_keys_public_id" ON "peer_keys" USING btree ("public_id");--> statement-breakpoint
CREATE UNIQUE INDEX "peer_keys_live_name" ON "peer_keys" USING btree ("name") WHERE "peer_keys"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "peer_messages_idempotency" ON "peer_messages" USING btree ("key_id","idempotency_key") WHERE "peer_messages"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "peer_messages_thread" ON "peer_messages" USING btree ("key_id","id");--> statement-breakpoint
CREATE INDEX "peer_messages_limits" ON "peer_messages" USING btree ("key_id","author","created_at");--> statement-breakpoint
CREATE INDEX "peer_messages_pending" ON "peer_messages" USING btree ("key_id") WHERE "peer_messages"."author" = 'peer' and "peer_messages"."delivered_at" is null;
