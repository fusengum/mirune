CREATE TABLE "export_files" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "export_files_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"target_id" bigint NOT NULL,
	"media_id" bigint NOT NULL,
	"program_id" bigint NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"rel_path" text,
	"size_bytes" bigint,
	"sha256" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"exported_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "export_files_target_media_unique" UNIQUE("target_id","media_id"),
	CONSTRAINT "export_files_target_rel_path_unique" UNIQUE("target_id","rel_path"),
	CONSTRAINT "export_files_state_check" CHECK ("export_files"."state" in ('pending', 'copying', 'done', 'failed', 'skipped', 'missed'))
);
--> statement-breakpoint
CREATE TABLE "export_targets" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "export_targets_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"uuid" uuid DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"dir" text NOT NULL,
	"scope" text DEFAULT 'kept' NOT NULL,
	"content" text DEFAULT 'converted' NOT NULL,
	"fallback" boolean DEFAULT true NOT NULL,
	"layout" text DEFAULT 'series' NOT NULL,
	"write_info" boolean DEFAULT true NOT NULL,
	"start_from" timestamp with time zone,
	"enabled" boolean DEFAULT true NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"state_since" timestamp with time zone,
	"free_bytes" bigint,
	"total_bytes" bigint,
	"measured_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "export_targets_uuid_unique" UNIQUE("uuid"),
	CONSTRAINT "export_targets_dir_unique" UNIQUE("dir"),
	CONSTRAINT "export_targets_scope_check" CHECK ("export_targets"."scope" in ('kept', 'all')),
	CONSTRAINT "export_targets_content_check" CHECK ("export_targets"."content" in ('converted', 'broadcast', 'both')),
	CONSTRAINT "export_targets_layout_check" CHECK ("export_targets"."layout" in ('series', 'channel', 'flat')),
	CONSTRAINT "export_targets_state_check" CHECK ("export_targets"."state" in ('ok', 'missing', 'full'))
);
--> statement-breakpoint
ALTER TABLE "export_files" ADD CONSTRAINT "export_files_target_id_export_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."export_targets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_files" ADD CONSTRAINT "export_files_media_id_program_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."program_media"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_files" ADD CONSTRAINT "export_files_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "export_files_media_id_idx" ON "export_files" USING btree ("media_id");--> statement-breakpoint
CREATE INDEX "export_files_program_id_idx" ON "export_files" USING btree ("program_id");