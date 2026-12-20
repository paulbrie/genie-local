-- The model a staffer runs on, as the Chief of Staff reports it in its thread (`cos -- thread staff T-n --model Opus`;
-- src/lib/chief/chat-store.ts reportWorker), for the page's team panel when the report names no agent of the chief's
-- (a Codex run, a job on a server, another terminal's agent): AGENTS.md "Chief of Staff page, step 2", the team at a
-- glance. Additive: one nullable column, read and written only with SQL; not declared in schema.ts. It is read through
-- `select *` (absent before it: no model) and written only when a model is given, so this build runs on a database
-- before it (a report with --model is refused in words there) and a build before it runs on one after.
ALTER TABLE "chief_thread_workers" ADD COLUMN "model" text;
