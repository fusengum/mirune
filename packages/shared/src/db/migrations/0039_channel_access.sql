ALTER TABLE "channels" ADD COLUMN "paid" boolean;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "access" text;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "access_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_access_check" CHECK ("channels"."access" in ('ok', 'card', 'none'));