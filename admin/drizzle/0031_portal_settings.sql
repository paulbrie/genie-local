CREATE TABLE "portal_settings" (
	"project_id" integer PRIMARY KEY NOT NULL,
	"show_live" boolean DEFAULT false NOT NULL,
	"show_dev" boolean DEFAULT false NOT NULL,
	"live_logs" boolean DEFAULT false NOT NULL,
	"dev_logs" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "portal_settings" ADD CONSTRAINT "portal_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;