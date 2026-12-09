CREATE TABLE IF NOT EXISTS "project_budget_acks" (
	"project_id" integer NOT NULL,
	"day" date NOT NULL,
	"acked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_budget_acks_project_id_day_pk" PRIMARY KEY("project_id","day")
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "budget_priority" integer DEFAULT 50 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "daily_share_percent" numeric;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "project_budget_acks" ADD CONSTRAINT "project_budget_acks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
