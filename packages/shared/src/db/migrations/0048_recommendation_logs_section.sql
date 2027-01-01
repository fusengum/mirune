ALTER TABLE "recommendation_logs" ADD COLUMN "section" text DEFAULT 'pick' NOT NULL;--> statement-breakpoint
ALTER TABLE "recommendation_logs" ADD COLUMN "explore" boolean DEFAULT false NOT NULL;