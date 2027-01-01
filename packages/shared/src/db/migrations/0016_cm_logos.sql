CREATE TABLE "cm_logos" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cm_logos_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"channel_id" bigint NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"verdict" text,
	"frame_width" integer,
	"frame_height" integer,
	"rect_x" integer,
	"rect_y" integer,
	"rect_w" integer,
	"rect_h" integer,
	"source_recorder" text NOT NULL,
	"source_record_id" bigint NOT NULL,
	"source_program_id" bigint,
	"storage_id" bigint,
	"frames" jsonb,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scan" jsonb,
	"checks" jsonb,
	"lgd" "bytea",
	"lgd_sha256" text,
	"error" text,
	"mismatch_since" timestamp with time zone,
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	CONSTRAINT "cm_logos_channel_version_unique" UNIQUE("channel_id","version"),
	CONSTRAINT "cm_logos_status_check" CHECK ("cm_logos"."status" in ('draft', 'scanning', 'checking', 'ready', 'failed', 'active', 'retired')),
	CONSTRAINT "cm_logos_verdict_check" CHECK ("cm_logos"."verdict" is null or "cm_logos"."verdict" in ('good', 'caution', 'poor')),
	CONSTRAINT "cm_logos_active_frame_check" CHECK ("cm_logos"."status" <> 'active' or ("cm_logos"."frame_width" is not null and "cm_logos"."frame_height" is not null and "cm_logos"."lgd" is not null))
);
--> statement-breakpoint
ALTER TABLE "cm_logos" ADD CONSTRAINT "cm_logos_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cm_logos" ADD CONSTRAINT "cm_logos_source_program_id_programs_id_fk" FOREIGN KEY ("source_program_id") REFERENCES "public"."programs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cm_logos" ADD CONSTRAINT "cm_logos_storage_id_storages_id_fk" FOREIGN KEY ("storage_id") REFERENCES "public"."storages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cm_logos" ADD CONSTRAINT "cm_logos_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cm_logos_active_unique" ON "cm_logos" USING btree ("channel_id","frame_width","frame_height") WHERE "cm_logos"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "cm_logos_working_unique" ON "cm_logos" USING btree ("channel_id") WHERE "cm_logos"."status" in ('draft', 'scanning', 'checking');--> statement-breakpoint
CREATE INDEX "cm_logos_status_idx" ON "cm_logos" USING btree ("status");