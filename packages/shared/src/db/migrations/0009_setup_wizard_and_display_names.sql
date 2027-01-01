CREATE TABLE "setup_tasks" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "setup_tasks_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"progress" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"result" jsonb,
	"error" text,
	"created_by" bigint,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "setup_tasks_kind_check" CHECK ("setup_tasks"."kind" in ('detect-tuners', 'scan-channels', 'probe-storage')),
	CONSTRAINT "setup_tasks_status_check" CHECK ("setup_tasks"."status" in ('queued', 'running', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "tuner_hosts" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "workers" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "setup_tasks" ADD CONSTRAINT "setup_tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "setup_tasks_kind_status_idx" ON "setup_tasks" USING btree ("kind","status");--> statement-breakpoint
-- 管理コマンドで全録を始めた環境（初期設定ウィザードを通していない）には、完了の印を付けておく。
-- 印がないとウィザードが出て、全録を始め直す流れに入ってしまうため（decideSetupGate でも同じ判定をする）
INSERT INTO "settings" ("key", "value")
SELECT 'setup.wizard', jsonb_build_object(
  'status', 'completed',
  'step', 8,
  'reached', 8,
  'completedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'assumedFromExisting', true,
  'draft', jsonb_build_object(
    'defaults', jsonb_build_object('ringDays', 2, 'quality', 'standard', 'retentionDays', 14),
    'channels', '{}'::jsonb,
    'region', null,
    'scanBsCs', true,
    'scanTaskId', null
  )
)
WHERE EXISTS (SELECT 1 FROM "channels" WHERE "timeshift_enabled")
ON CONFLICT ("key") DO NOTHING;
