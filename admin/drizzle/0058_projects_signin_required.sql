-- A project whose apps are for those signed in to the admin only (src/lib/project-signin.ts; the Access tab): nginx
-- asks the admin's sign-in check before each request reaches them. Off for every project: all stay public, as before.
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "signin_required" boolean DEFAULT false NOT NULL;
