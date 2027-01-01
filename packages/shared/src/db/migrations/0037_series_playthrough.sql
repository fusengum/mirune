ALTER TABLE "users" ADD COLUMN "auto_next_episode" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "skip_watched_episodes" boolean DEFAULT false NOT NULL;