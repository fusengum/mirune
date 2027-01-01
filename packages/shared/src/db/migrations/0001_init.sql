CREATE TABLE "channels" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "channels_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"network_id" integer NOT NULL,
	"service_id" integer NOT NULL,
	"mirakc_service_id" bigint NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"channel" text NOT NULL,
	"transport_group" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"timeshift_enabled" boolean DEFAULT false NOT NULL,
	"keep_hours_mask" integer DEFAULT 16777215 NOT NULL,
	"quality" text DEFAULT 'standard' NOT NULL,
	"ring_days" numeric(4, 1) DEFAULT '2' NOT NULL,
	"ring_storage_id" bigint,
	"retention_days" integer DEFAULT 14 NOT NULL,
	"default_profile_id" bigint,
	"measured_gb_per_hour" numeric(6, 2),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channels_network_id_service_id_unique" UNIQUE("network_id","service_id"),
	CONSTRAINT "channels_mirakc_service_id_unique" UNIQUE("mirakc_service_id"),
	CONSTRAINT "channels_type_check" CHECK ("channels"."type" in ('GR', 'BS', 'CS')),
	CONSTRAINT "channels_quality_check" CHECK ("channels"."quality" in ('high', 'standard', 'long')),
	CONSTRAINT "channels_keep_hours_mask_check" CHECK ("channels"."keep_hours_mask" between 0 and 16777215),
	CONSTRAINT "channels_mirakc_service_id_check" CHECK ("channels"."mirakc_service_id" = "channels"."network_id"::bigint * 100000 + "channels"."service_id"),
	CONSTRAINT "channels_ring_days_check" CHECK ("channels"."ring_days" > 0),
	CONSTRAINT "channels_retention_days_check" CHECK ("channels"."retention_days" > 0)
);
--> statement-breakpoint
CREATE TABLE "config_revisions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "config_revisions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"target" text NOT NULL,
	"yaml" text NOT NULL,
	"ring_plan" jsonb,
	"hash" text NOT NULL,
	"created_by" bigint,
	"apply_mode" text NOT NULL,
	"scheduled_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_revisions_target_check" CHECK ("config_revisions"."target" in ('mirakc_a', 'mirakc_b')),
	CONSTRAINT "config_revisions_apply_mode_check" CHECK ("config_revisions"."apply_mode" in ('now', 'maintenance')),
	CONSTRAINT "config_revisions_status_check" CHECK ("config_revisions"."status" in ('pending', 'applied', 'failed', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "encode_profiles" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "encode_profiles_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"genre_lv1" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"fps_mode" text NOT NULL,
	"deinterlace" text NOT NULL,
	"quality_params" jsonb NOT NULL,
	"extra_args" text[] DEFAULT '{}'::text[] NOT NULL,
	"is_builtin" boolean DEFAULT false NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "encode_profiles_fps_mode_check" CHECK ("encode_profiles"."fps_mode" in ('cfr60', 'film24', 'vfr')),
	CONSTRAINT "encode_profiles_deinterlace_check" CHECK ("encode_profiles"."deinterlace" in ('bwdif', 'bob', 'none'))
);
--> statement-breakpoint
CREATE TABLE "quality_rules" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "quality_rules_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"priority" integer NOT NULL,
	"match_kind" text NOT NULL,
	"pattern" text NOT NULL,
	"channel_id" bigint,
	"quality" text,
	"profile_id" bigint,
	"retention_days" integer,
	"auto_keep" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quality_rules_match_kind_check" CHECK ("quality_rules"."match_kind" in ('keyword', 'genre')),
	CONSTRAINT "quality_rules_quality_check" CHECK ("quality_rules"."quality" is null or "quality_rules"."quality" in ('high', 'standard', 'long'))
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "storages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "storages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"path" text NOT NULL,
	"total_bytes" bigint DEFAULT 0 NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"measured_at" timestamp with time zone,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storages_path_unique" UNIQUE("path"),
	CONSTRAINT "storages_kind_check" CHECK ("storages"."kind" in ('ring', 'archive'))
);
--> statement-breakpoint
CREATE TABLE "tuner_hosts" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tuner_hosts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"base_url" text,
	"status" text DEFAULT 'unknown' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tuner_hosts_name_unique" UNIQUE("name"),
	CONSTRAINT "tuner_hosts_kind_check" CHECK ("tuner_hosts"."kind" in ('local', 'mirakc', 'mirakurun')),
	CONSTRAINT "tuner_hosts_status_check" CHECK ("tuner_hosts"."status" in ('online', 'offline', 'unknown')),
	CONSTRAINT "tuner_hosts_base_url_check" CHECK (("tuner_hosts"."kind" = 'local') = ("tuner_hosts"."base_url" is null))
);
--> statement-breakpoint
CREATE TABLE "tuners" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tuners_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"host_id" bigint NOT NULL,
	"name" text NOT NULL,
	"preset" text,
	"band" text NOT NULL,
	"role" text DEFAULT 'unused' NOT NULL,
	"command" text,
	"remote_index" integer,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tuners_host_id_name_unique" UNIQUE("host_id","name"),
	CONSTRAINT "tuners_band_check" CHECK ("tuners"."band" in ('gr', 'bs_cs', 'any')),
	CONSTRAINT "tuners_role_check" CHECK ("tuners"."role" in ('timeshift', 'reserve', 'unused'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "users_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"login" text NOT NULL,
	"display_name" text NOT NULL,
	"is_admin" boolean DEFAULT false NOT NULL,
	"display_mode" text DEFAULT 'normal' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_login_unique" UNIQUE("login"),
	CONSTRAINT "users_display_mode_check" CHECK ("users"."display_mode" in ('normal', 'tv'))
);
--> statement-breakpoint
CREATE TABLE "workers" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "workers_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"roles" text[] NOT NULL,
	"flavor" text NOT NULL,
	"encode_backend" text DEFAULT 'auto' NOT NULL,
	"stream_backend" text DEFAULT 'auto' NOT NULL,
	"software_fallback" boolean DEFAULT false NOT NULL,
	"concurrency" integer DEFAULT 1 NOT NULL,
	"encode_window_start" integer,
	"encode_window_end" integer,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"measured_fps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_heartbeat_at" timestamp with time zone,
	"status" text DEFAULT 'unknown' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workers_name_unique" UNIQUE("name"),
	CONSTRAINT "workers_flavor_check" CHECK ("workers"."flavor" in ('nvidia', 'intel', 'cpu')),
	CONSTRAINT "workers_encode_backend_check" CHECK ("workers"."encode_backend" in ('auto', 'nvenc', 'qsv', 'amf', 'software')),
	CONSTRAINT "workers_stream_backend_check" CHECK ("workers"."stream_backend" in ('auto', 'nvenc', 'qsv', 'amf', 'software')),
	CONSTRAINT "workers_status_check" CHECK ("workers"."status" in ('online', 'offline', 'unknown')),
	CONSTRAINT "workers_concurrency_check" CHECK ("workers"."concurrency" >= 1),
	CONSTRAINT "workers_encode_window_check" CHECK (("workers"."encode_window_start" is null and "workers"."encode_window_end" is null) or ("workers"."encode_window_start" between 0 and 23 and "workers"."encode_window_end" between 0 and 24))
);
--> statement-breakpoint
CREATE TABLE "channel_health" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "channel_health_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"channel_id" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"drops" integer DEFAULT 0 NOT NULL,
	"tei" integer DEFAULT 0 NOT NULL,
	"cc_errors" integer DEFAULT 0 NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_health_source_check" CHECK ("channel_health"."source" in ('extract', 'probe'))
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"program_id" bigint,
	"media_id" bigint,
	"queue" text NOT NULL,
	"bullmq_job_id" text NOT NULL,
	"worker_id" bigint,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text,
	"log_path" text,
	"metrics" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_kind_check" CHECK ("jobs"."kind" in ('convert', 'keep_copy', 'export', 'thumbnail')),
	CONSTRAINT "jobs_state_check" CHECK ("jobs"."state" in ('queued', 'active', 'completed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "keeps" (
	"program_id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"keep_broadcast" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "notifications_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"message" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedupe_key" text NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_severity_check" CHECK ("notifications"."severity" in ('info', 'warning', 'error'))
);
--> statement-breakpoint
CREATE TABLE "program_media" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "program_media_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"program_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"quality" text,
	"profile_id" bigint,
	"profile_snapshot" jsonb,
	"storage_id" bigint,
	"path" text,
	"size_bytes" bigint,
	"duration_ms" integer,
	"mirakc_recorder" text,
	"mirakc_record_id" bigint,
	"recorded_from" timestamp with time zone,
	"recorded_to" timestamp with time zone,
	"is_partial" boolean DEFAULT false NOT NULL,
	"source_tei" integer,
	"source_cc_errors" integer,
	"probe" jsonb,
	"sha256" text,
	"estimated_overwrite_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"thumbnail_path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "program_media_kind_check" CHECK ("program_media"."kind" in ('broadcast', 'converted')),
	CONSTRAINT "program_media_status_check" CHECK (("program_media"."kind" = 'broadcast' and "program_media"."status" in ('recording', 'available', 'overwritten', 'copied')) or ("program_media"."kind" = 'converted' and "program_media"."status" in ('queued', 'extracting', 'encoding', 'verifying', 'ready', 'expired', 'deleted', 'failed'))),
	CONSTRAINT "program_media_quality_check" CHECK ("program_media"."quality" is null or "program_media"."quality" in ('high', 'standard', 'long'))
);
--> statement-breakpoint
CREATE TABLE "programs" (
	"id" bigint PRIMARY KEY NOT NULL,
	"channel_id" bigint NOT NULL,
	"event_id" integer NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"extended" jsonb,
	"genres" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"has_caption" boolean DEFAULT false NOT NULL,
	"audios" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"series_id" bigint,
	"series_basis" text,
	"eit_series" jsonb,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "programs_series_basis_check" CHECK ("programs"."series_basis" is null or "programs"."series_basis" in ('eit_series', 'title_slot', 'none'))
);
--> statement-breakpoint
CREATE TABLE "series" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "series_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"key" text NOT NULL,
	"name" text NOT NULL,
	"channel_id" bigint NOT NULL,
	"basis" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "series_key_unique" UNIQUE("key"),
	CONSTRAINT "series_basis_check" CHECK ("series"."basis" in ('eit_series', 'title_slot'))
);
--> statement-breakpoint
CREATE TABLE "series_rules" (
	"series_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"always_keep" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "series_rules_pk" PRIMARY KEY("series_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "user_keywords" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "user_keywords_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"keyword" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_keywords_user_id_keyword_unique" UNIQUE("user_id","keyword")
);
--> statement-breakpoint
CREATE TABLE "watch_states" (
	"user_id" bigint NOT NULL,
	"program_id" bigint NOT NULL,
	"position_ms" integer DEFAULT 0 NOT NULL,
	"finished" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watch_states_pk" PRIMARY KEY("user_id","program_id")
);
--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_ring_storage_id_storages_id_fk" FOREIGN KEY ("ring_storage_id") REFERENCES "public"."storages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_default_profile_id_encode_profiles_id_fk" FOREIGN KEY ("default_profile_id") REFERENCES "public"."encode_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_revisions" ADD CONSTRAINT "config_revisions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rules" ADD CONSTRAINT "quality_rules_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rules" ADD CONSTRAINT "quality_rules_profile_id_encode_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."encode_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tuners" ADD CONSTRAINT "tuners_host_id_tuner_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."tuner_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_health" ADD CONSTRAINT "channel_health_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_media_id_program_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."program_media"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_worker_id_workers_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."workers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keeps" ADD CONSTRAINT "keeps_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keeps" ADD CONSTRAINT "keeps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_profile_id_encode_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."encode_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_storage_id_storages_id_fk" FOREIGN KEY ("storage_id") REFERENCES "public"."storages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "programs" ADD CONSTRAINT "programs_series_id_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."series"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series" ADD CONSTRAINT "series_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series_rules" ADD CONSTRAINT "series_rules_series_id_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series_rules" ADD CONSTRAINT "series_rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_keywords" ADD CONSTRAINT "user_keywords_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_states" ADD CONSTRAINT "watch_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_states" ADD CONSTRAINT "watch_states_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "config_revisions_target_status_idx" ON "config_revisions" USING btree ("target","status");--> statement-breakpoint
CREATE INDEX "quality_rules_priority_idx" ON "quality_rules" USING btree ("priority");--> statement-breakpoint
CREATE INDEX "channel_health_channel_id_at_idx" ON "channel_health" USING btree ("channel_id","at");--> statement-breakpoint
CREATE INDEX "jobs_state_idx" ON "jobs" USING btree ("state");--> statement-breakpoint
CREATE INDEX "jobs_media_id_idx" ON "jobs" USING btree ("media_id");--> statement-breakpoint
CREATE INDEX "notifications_dedupe_key_idx" ON "notifications" USING btree ("dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "program_media_broadcast_record_unique" ON "program_media" USING btree ("mirakc_recorder","mirakc_record_id") WHERE "program_media"."kind" = 'broadcast';--> statement-breakpoint
CREATE INDEX "program_media_program_id_kind_idx" ON "program_media" USING btree ("program_id","kind");--> statement-breakpoint
CREATE INDEX "program_media_status_idx" ON "program_media" USING btree ("status");--> statement-breakpoint
CREATE INDEX "program_media_expires_at_idx" ON "program_media" USING btree ("expires_at") WHERE "program_media"."kind" = 'converted' and "program_media"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "program_media_estimated_overwrite_at_idx" ON "program_media" USING btree ("estimated_overwrite_at") WHERE "program_media"."kind" = 'broadcast';--> statement-breakpoint
CREATE INDEX "programs_channel_id_start_at_idx" ON "programs" USING btree ("channel_id","start_at");--> statement-breakpoint
CREATE INDEX "programs_start_at_idx" ON "programs" USING btree ("start_at");--> statement-breakpoint
CREATE INDEX "programs_name_trgm_idx" ON "programs" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "programs_description_trgm_idx" ON "programs" USING gin ("description" gin_trgm_ops);