ALTER TABLE "export_files" DROP CONSTRAINT "export_files_state_check";--> statement-breakpoint
ALTER TABLE "export_files" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_files" ADD COLUMN "verify_mode" text;--> statement-breakpoint
ALTER TABLE "export_files" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_files" ADD COLUMN "recopied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_targets" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_targets" ADD COLUMN "suspect_count" integer;--> statement-breakpoint
ALTER TABLE "export_targets" DROP COLUMN "write_info";--> statement-breakpoint
ALTER TABLE "export_files" ADD CONSTRAINT "export_files_verify_mode_check" CHECK ("export_files"."verify_mode" in ('direct', 'nocache'));--> statement-breakpoint
ALTER TABLE "export_files" ADD CONSTRAINT "export_files_state_check" CHECK ("export_files"."state" in ('pending', 'copying', 'done', 'failed', 'skipped', 'missed', 'lost'));