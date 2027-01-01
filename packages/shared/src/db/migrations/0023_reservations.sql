CREATE TABLE "reservations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reservations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"program_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"mode" text NOT NULL,
	"backend" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"conflict" boolean DEFAULT false NOT NULL,
	"priority" smallint DEFAULT 1 NOT NULL,
	"keep_after" boolean DEFAULT false NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"storage_id" bigint,
	"content_path" text,
	"external_id" text,
	"failed_reason" text,
	"recording_started_at" timestamp with time zone,
	"media_id" bigint,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservations_mode_check" CHECK ("reservations"."mode" in ('tuner', 'timeshift')),
	CONSTRAINT "reservations_backend_check" CHECK ("reservations"."backend" in ('mirakc', 'edcb', 'none')),
	CONSTRAINT "reservations_status_check" CHECK ("reservations"."status" in ('pending', 'waiting_epg', 'scheduled', 'rescheduling', 'recording', 'finished', 'failed', 'cancelled', 'expired')),
	CONSTRAINT "reservations_priority_check" CHECK ("reservations"."priority" between 1 and 2),
	CONSTRAINT "reservations_time_check" CHECK ("reservations"."end_at" > "reservations"."start_at")
);
--> statement-breakpoint
ALTER TABLE "program_media" DROP CONSTRAINT "program_media_status_check";--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "origin" text DEFAULT 'timeshift' NOT NULL;--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "reservation_id" bigint;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_storage_id_storages_id_fk" FOREIGN KEY ("storage_id") REFERENCES "public"."storages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reservations_program_active_unique" ON "reservations" USING btree ("program_id") WHERE "reservations"."status" not in ('cancelled', 'failed', 'expired');--> statement-breakpoint
CREATE INDEX "reservations_start_at_idx" ON "reservations" USING btree ("start_at");--> statement-breakpoint
CREATE INDEX "reservations_status_idx" ON "reservations" USING btree ("status");--> statement-breakpoint
CREATE INDEX "reservations_program_id_idx" ON "reservations" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX "program_media_reservation_id_idx" ON "program_media" USING btree ("reservation_id");--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_origin_check" CHECK ("program_media"."origin" in ('timeshift', 'reservation', 'edcb'));--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_status_check" CHECK (("program_media"."kind" = 'broadcast' and "program_media"."status" in ('recording', 'available', 'overwritten', 'copied', 'detached', 'recorded', 'expired', 'deleted')) or ("program_media"."kind" = 'converted' and "program_media"."status" in ('queued', 'extracting', 'encoding', 'verifying', 'ready', 'expired', 'deleted', 'failed', 'cancelled')));