-- The Armata bridge (src/lib/peers/armata.ts; a sibling of the frontier bridge, 0045): which Armata battle workers and
-- calls a key with the armata scope may use (`armata_grant`: {"workers": [names], "calls": "status" | "all"}; null, a
-- key given the scope alone: nothing), and the bridge's activity (battles started, failures; never a body), the last
-- 2,000 kept by armata-store.ts. Additive and by hand, neither declared in schema.ts (as frontier_grant): a build
-- live before it ignores both, and this build before it answers the Armata routes with 503 not_ready.
ALTER TABLE "peer_keys" ADD COLUMN "armata_grant" jsonb;
--> statement-breakpoint
CREATE TABLE "armata_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"key_id" integer,
	"key_name" text,
	"server" text,
	"op" text NOT NULL,
	"status" integer,
	"code" text,
	"ms" integer
);
--> statement-breakpoint
ALTER TABLE "armata_events" ADD CONSTRAINT "armata_events_key_id_peer_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."peer_keys"("id") ON DELETE set null ON UPDATE no action;
