ALTER TABLE "channel_health" ADD COLUMN "scrambled" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "source_scrambled" integer;