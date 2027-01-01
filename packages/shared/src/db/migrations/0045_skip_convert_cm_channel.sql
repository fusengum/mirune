ALTER TABLE "program_media" DROP CONSTRAINT "program_media_convert_skip_reason_check";--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "cm_detection" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "quality_rules" ADD COLUMN "skip_convert" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_convert_skip_reason_check" CHECK ("program_media"."convert_skip_reason" is null or "program_media"."convert_skip_reason" in ('too_short', 'outside_hours', 'no_profile', 'no_archive', 'rule_skip'));