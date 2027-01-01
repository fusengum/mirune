CREATE TABLE "cm_analyses" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cm_analyses_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"mirakc_recorder" text NOT NULL,
	"mirakc_record_id" bigint NOT NULL,
	"program_id" bigint,
	"logo_id" bigint NOT NULL,
	"status" text NOT NULL,
	"skip_reason" text,
	"source" text DEFAULT 'broadcast' NOT NULL,
	"method_version" integer NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"origin_pts" bigint,
	"segments" jsonb,
	"match_rate" real,
	"metrics" jsonb,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cm_analyses_record_logo_unique" UNIQUE("mirakc_recorder","mirakc_record_id","logo_id"),
	CONSTRAINT "cm_analyses_status_check" CHECK ("cm_analyses"."status" in ('queued', 'running', 'done', 'skipped', 'failed')),
	CONSTRAINT "cm_analyses_skip_reason_check" CHECK ("cm_analyses"."skip_reason" is null or "cm_analyses"."skip_reason" in ('overwritten', 'size_mismatch', 'logo_absent', 'implausible', 'logo_retired')),
	CONSTRAINT "cm_analyses_source_check" CHECK ("cm_analyses"."source" in ('broadcast', 'converted'))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "auto_skip_cm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "play_origin_pts" bigint;--> statement-breakpoint
ALTER TABLE "cm_analyses" ADD CONSTRAINT "cm_analyses_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cm_analyses" ADD CONSTRAINT "cm_analyses_logo_id_cm_logos_id_fk" FOREIGN KEY ("logo_id") REFERENCES "public"."cm_logos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cm_analyses_logo_status_idx" ON "cm_analyses" USING btree ("logo_id","status");--> statement-breakpoint
CREATE INDEX "cm_analyses_program_id_idx" ON "cm_analyses" USING btree ("program_id");