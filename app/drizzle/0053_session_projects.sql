CREATE TABLE IF NOT EXISTS "session_projects" (
	"session_id" text PRIMARY KEY NOT NULL,
	"cwd" text NOT NULL,
	"project_id" integer,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "interactive_share_percent" integer;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "burst_percent" integer;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "session_projects" ADD CONSTRAINT "session_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_projects_project_id_idx" ON "session_projects" USING btree ("project_id");