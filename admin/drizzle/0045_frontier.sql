-- Frontier (the admin's Frontier page; src/lib/peers): which workers and calls a key with the frontier scope may use
-- (`frontier_grant`: {"workers": "all" | [names], "calls": "status" | "all"}; null, a key granted before this or by
-- the CLI: everything, as before), and the bridge's activity (sessions made and ended, failures; never a body), the
-- last 2,000 kept by frontier-store.ts. Additive and by hand, neither declared in schema.ts (as allowed_from, 0043):
-- a build live before it ignores both, and this build before it reads every key as granted everything.
ALTER TABLE "peer_keys" ADD COLUMN "frontier_grant" jsonb;
--> statement-breakpoint
CREATE TABLE "frontier_events" (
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
ALTER TABLE "frontier_events" ADD CONSTRAINT "frontier_events_key_id_peer_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."peer_keys"("id") ON DELETE set null ON UPDATE no action;
