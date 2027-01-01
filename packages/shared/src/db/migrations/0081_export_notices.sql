ALTER TABLE "export_targets" ADD COLUMN "missing_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_targets" ADD COLUMN "full_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_targets" ADD COLUMN "failed_notified_at" timestamp with time zone;