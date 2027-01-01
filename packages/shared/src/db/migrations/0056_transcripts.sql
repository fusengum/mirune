CREATE TABLE "recording_transcripts" (
	"recording_id" bigint PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"method_version" integer NOT NULL,
	"model" text,
	"source_media_id" bigint,
	"origin_pts" bigint,
	"captions_attempt" integer,
	"progress_ms" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"line_count" integer DEFAULT 0 NOT NULL,
	"dropped_count" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_transcripts_status_check" CHECK ("recording_transcripts"."status" in ('queued', 'done', 'none', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "caption_lines" DROP CONSTRAINT "caption_lines_recording_id_recording_captions_recording_id_fk";
--> statement-breakpoint
ALTER TABLE "caption_lines" ADD COLUMN "source" text DEFAULT 'caption' NOT NULL;--> statement-breakpoint
ALTER TABLE "recording_transcripts" ADD CONSTRAINT "recording_transcripts_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_transcripts" ADD CONSTRAINT "recording_transcripts_source_media_id_program_media_id_fk" FOREIGN KEY ("source_media_id") REFERENCES "public"."program_media"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caption_lines" ADD CONSTRAINT "caption_lines_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caption_lines" ADD CONSTRAINT "caption_lines_source_check" CHECK ("caption_lines"."source" in ('caption', 'audio', 'telop'));