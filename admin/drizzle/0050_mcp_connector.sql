-- The Claude connector, step 1 (src/lib/mcp/store.ts): a remote MCP server inside the admin for the owner's Claude app,
-- OAuth 2.1 for one user. Additive: five new tables, read and written only with SQL; none declared in schema.ts, so a
-- build before it names none of them, and this build before it answers "not ready" (503). The voice tasks and their
-- questions (mcp_tasks, mcp_questions) come with step 2's migration.
CREATE TABLE "mcp_owner" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"email" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"set_by" text,
	CONSTRAINT "mcp_owner_one" CHECK ("mcp_owner"."id" = 1),
	CONSTRAINT "mcp_owner_email_lower" CHECK ("mcp_owner"."email" = lower("mcp_owner"."email"))
);
--> statement-breakpoint
CREATE TABLE "mcp_clients" (
	"id" serial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "mcp_clients_client_id" UNIQUE("client_id"),
	CONSTRAINT "mcp_clients_client_id_shape" CHECK ("mcp_clients"."client_id" ~ '^mcpc_[a-z2-7]{16}$')
);
--> statement-breakpoint
CREATE TABLE "mcp_auth_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"scope" text NOT NULL,
	"resource" text NOT NULL,
	"state" text,
	"address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decision" text,
	"decided_at" timestamp with time zone,
	"decided_by" text,
	-- the code's SHA-256 only; one use, 60 s; the family of the tokens it gave, revoked if it comes back
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_used_at" timestamp with time zone,
	"family" text,
	CONSTRAINT "mcp_auth_requests_code_hash" UNIQUE("code_hash"),
	CONSTRAINT "mcp_auth_requests_decision" CHECK ("mcp_auth_requests"."decision" is null or "mcp_auth_requests"."decision" in ('approved', 'denied'))
);
--> statement-breakpoint
CREATE TABLE "mcp_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"lookup_id" text NOT NULL,
	"kind" text NOT NULL,
	"family" text NOT NULL,
	-- the token's SHA-256 only
	"token_hash" text NOT NULL,
	"user_email" text NOT NULL,
	"client_id" text NOT NULL,
	"resource" text NOT NULL,
	"scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	-- a refresh token rotated (used once); presented again, its family is revoked
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_why" text,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "mcp_tokens_lookup_id" UNIQUE("lookup_id"),
	CONSTRAINT "mcp_tokens_kind" CHECK ("mcp_tokens"."kind" in ('access', 'refresh')),
	CONSTRAINT "mcp_tokens_hash" CHECK ("mcp_tokens"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "mcp_tokens_family_idx" ON "mcp_tokens" USING btree ("family");
--> statement-breakpoint
CREATE TABLE "mcp_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"token_id" integer,
	"client_id" text,
	"address" text,
	"method" text NOT NULL,
	"tool" text,
	"arguments" text,
	"outcome" text NOT NULL,
	"spoken" text,
	"ms" integer
);
--> statement-breakpoint
CREATE INDEX "mcp_audit_at_idx" ON "mcp_audit" USING btree ("at");
