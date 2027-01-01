ALTER TABLE "recommendation_logs" ADD COLUMN "params_version" smallint;--> statement-breakpoint
ALTER TABLE "recommendation_snapshots" ADD COLUMN "params_version" smallint;--> statement-breakpoint
ALTER TABLE "watch_events" ADD COLUMN "recommendation_log_id" bigint;--> statement-breakpoint
ALTER TABLE "watch_events" ADD CONSTRAINT "watch_events_recommendation_log_id_recommendation_logs_id_fk" FOREIGN KEY ("recommendation_log_id") REFERENCES "public"."recommendation_logs"("id") ON DELETE set null ON UPDATE no action;