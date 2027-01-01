CREATE TABLE "caption_lines" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "caption_lines_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"recording_id" bigint NOT NULL,
	"start_ms" integer NOT NULL,
	"text" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recording_captions" (
	"recording_id" bigint PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"method_version" integer NOT NULL,
	"source_media_id" bigint,
	"origin_pts" bigint,
	"line_count" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_captions_status_check" CHECK ("recording_captions"."status" in ('queued', 'done', 'none', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "caption_lines" ADD CONSTRAINT "caption_lines_recording_id_recording_captions_recording_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recording_captions"("recording_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_captions" ADD CONSTRAINT "recording_captions_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_captions" ADD CONSTRAINT "recording_captions_source_media_id_program_media_id_fk" FOREIGN KEY ("source_media_id") REFERENCES "public"."program_media"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "caption_lines_recording_id_start_ms_idx" ON "caption_lines" USING btree ("recording_id","start_ms");--> statement-breakpoint
CREATE INDEX "caption_lines_text_trgm_idx" ON "caption_lines" USING gin ((lower(normalize("text", NFKC))) gin_trgm_ops);