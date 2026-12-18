-- Peers (src/lib/peers): the addresses a key may be used from (IPv4/IPv6 addresses or ranges, as core.ts' parseAllowEntry
-- spells them); empty, the default: any, as before. By hand, not declared in schema.ts (as mail_settings.act, 0041):
-- store.ts reads it through to_jsonb(k), so a build live before 0043 and one after both run on either database.
ALTER TABLE "peer_keys" ADD COLUMN "allowed_from" text[] DEFAULT '{}'::text[] NOT NULL;
