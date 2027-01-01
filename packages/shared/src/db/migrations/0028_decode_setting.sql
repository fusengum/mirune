ALTER TABLE "tuner_hosts" ADD COLUMN "decode_setting" text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
ALTER TABLE "tuner_hosts" ADD COLUMN "decode_detected" text;--> statement-breakpoint
ALTER TABLE "tuner_hosts" ADD COLUMN "decode_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tuner_hosts" ADD CONSTRAINT "tuner_hosts_decode_setting_check" CHECK ("tuner_hosts"."decode_setting" in ('auto', 'upstream', 'server'));--> statement-breakpoint
ALTER TABLE "tuner_hosts" ADD CONSTRAINT "tuner_hosts_decode_detected_check" CHECK ("tuner_hosts"."decode_detected" is null or "tuner_hosts"."decode_detected" in ('upstream', 'server'));