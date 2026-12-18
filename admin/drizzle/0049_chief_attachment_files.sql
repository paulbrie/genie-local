-- The Chief of Staff page, step 3: any file in the chat (src/lib/chief/attach-store.ts). Additive: the checks on
-- chief_attachments widened to a third kind, 'file' (anything that is no picture or video, stored as .bin and served
-- as application/octet-stream, only ever downloaded), and one check more that holds a file to exactly that. Nothing
-- is renamed or removed. A build before it never writes a file (and doesn't serve one); this build on a database
-- before it refuses a file ("not ready") while pictures and videos work.
ALTER TABLE "chief_attachments" DROP CONSTRAINT "chief_attachments_kind";--> statement-breakpoint
ALTER TABLE "chief_attachments" ADD CONSTRAINT "chief_attachments_kind" CHECK ("chief_attachments"."kind" is null or "chief_attachments"."kind" in ('image', 'video', 'file'));--> statement-breakpoint
ALTER TABLE "chief_attachments" DROP CONSTRAINT "chief_attachments_ext";--> statement-breakpoint
ALTER TABLE "chief_attachments" ADD CONSTRAINT "chief_attachments_ext" CHECK ("chief_attachments"."ext" is null or "chief_attachments"."ext" in ('png', 'jpg', 'gif', 'webp', 'avif', 'mp4', 'webm', 'mov', 'bin'));--> statement-breakpoint
ALTER TABLE "chief_attachments" ADD CONSTRAINT "chief_attachments_file" CHECK (("chief_attachments"."kind" is distinct from 'file' or ("chief_attachments"."ext" = 'bin' and "chief_attachments"."mime" = 'application/octet-stream')) and ("chief_attachments"."ext" is distinct from 'bin' or "chief_attachments"."kind" = 'file'));
