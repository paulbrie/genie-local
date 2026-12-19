-- The voice call in the admin, part 1 (src/lib/voice; AGENTS.md "The voice call in the admin"): the owner talks to the
-- factory from the Chief of Staff page, the call's tools running through their own page and the Claude connector's
-- tool functions. Additive: chief_messages.via's check widened to a second value, two new tables and one nullable
-- column on mcp_audit; nothing renamed or removed, none of it declared in schema.ts (read and written with SQL). A
-- build before it never writes 'voice_call' nor names the new tables; this build before it says the voice call isn't
-- ready (its routes 503, no Talk button), and the Claude connector's closed projects fall back to the default list.
-- 0051 must be applied before it (drizzle-kit applies only migrations newer than the last one applied).
--
-- Where a person's message came from: null (the page), 'claude_connector' (0052: the Claude app through the
-- connector), or 'voice_call' (spoken in a voice call on the Chief of Staff page by the owner, read back and confirmed).
ALTER TABLE "chief_messages" DROP CONSTRAINT "chief_messages_via";--> statement-breakpoint
ALTER TABLE "chief_messages" ADD CONSTRAINT "chief_messages_via" CHECK ("chief_messages"."via" is null or ("chief_messages"."via" in ('claude_connector', 'voice_call') and "chief_messages"."author" = 'user'));--> statement-breakpoint
-- One row: whether the owner turned voice calls on (the env's VOICE_CALL=on is needed too), the projects closed to
-- voice and to the Claude connector (by folder name; a renamed project keeps its old name in the list too), the caps
-- on minutes, and the place part 2's ElevenLabs key and agent will go (empty until then; the key encrypted as the
-- projects' tokens are, src/lib/crypto.ts).
CREATE TABLE "voice_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"closed_projects" text[] DEFAULT '{evoplayground,omv-prototype}' NOT NULL,
	"daily_cap_minutes" integer DEFAULT 30 NOT NULL,
	"monthly_cap_minutes" integer DEFAULT 700 NOT NULL,
	"api_key_enc" text,
	"api_key_hint" text,
	"agent_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "voice_settings_one" CHECK ("voice_settings"."id" = 1),
	CONSTRAINT "voice_settings_daily_cap" CHECK ("voice_settings"."daily_cap_minutes" between 1 and 600),
	CONSTRAINT "voice_settings_monthly_cap" CHECK ("voice_settings"."monthly_cap_minutes" between 1 and 20000)
);
--> statement-breakpoint
INSERT INTO "voice_settings" ("id") VALUES (1) ON CONFLICT DO NOTHING;--> statement-breakpoint
-- A call: whose, through which provider ('stand-in' on a test instance only, 'elevenlabs' from part 2), when it
-- started, when it must end (15 minutes, or what is left of the day's cap), when and how it ended, its length, its
-- tool calls and the writes posted. At most one call not ended per owner. No word of the call is kept here.
CREATE TABLE "voice_calls" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_email" text NOT NULL,
	"provider" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_how" text,
	"seconds" integer,
	"tool_calls" integer DEFAULT 0 NOT NULL,
	"writes" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "voice_calls_provider" CHECK ("voice_calls"."provider" in ('stand-in', 'elevenlabs')),
	CONSTRAINT "voice_calls_ended_how" CHECK ("voice_calls"."ended_how" is null or "voice_calls"."ended_how" in ('ended', 'expired', 'silence', 'hidden', 'error', 'cap', 'other_tab'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "voice_calls_one_live" ON "voice_calls" USING btree ("owner_email") WHERE "voice_calls"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "voice_calls_started_idx" ON "voice_calls" USING btree ("started_at");--> statement-breakpoint
-- The audit of a call's tool calls: the connector's own table, the call in place of a token.
ALTER TABLE "mcp_audit" ADD COLUMN "call_id" integer;
