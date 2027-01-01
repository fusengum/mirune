CREATE TABLE "recording_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "recording_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"recorder" text,
	"host_id" bigint,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_events_kind_check" CHECK ("recording_events"."kind" in ('recorder_started', 'recorder_stopped', 'record_started', 'events_connected', 'events_disconnected', 'mirakc_restarted', 'host_unreachable', 'host_reachable', 'recording_unreadable', 'recording_readable'))
);
--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "convert_skip_reason" text;--> statement-breakpoint
ALTER TABLE "recording_events" ADD CONSTRAINT "recording_events_host_id_tuner_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."tuner_hosts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recording_events_at_idx" ON "recording_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "recording_events_recorder_at_idx" ON "recording_events" USING btree ("recorder","at");--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_convert_skip_reason_check" CHECK ("program_media"."convert_skip_reason" is null or "program_media"."convert_skip_reason" in ('too_short', 'outside_hours', 'no_profile', 'no_archive'));