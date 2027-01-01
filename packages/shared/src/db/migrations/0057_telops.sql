CREATE TABLE "recording_telops" (
	"recording_id" bigint PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"method_version" integer NOT NULL,
	"source_media_id" bigint,
	"origin_pts" bigint,
	"progress_ms" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"line_count" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_telops_status_check" CHECK ("recording_telops"."status" in ('queued', 'done', 'none', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "recording_telops" ADD CONSTRAINT "recording_telops_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_telops" ADD CONSTRAINT "recording_telops_source_media_id_program_media_id_fk" FOREIGN KEY ("source_media_id") REFERENCES "public"."program_media"("id") ON DELETE set null ON UPDATE no action;