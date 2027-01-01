ALTER TABLE "config_revisions" DROP CONSTRAINT "config_revisions_created_by_users_id_fk";
--> statement-breakpoint
ALTER TABLE "setup_tasks" DROP CONSTRAINT "setup_tasks_created_by_users_id_fk";
--> statement-breakpoint
ALTER TABLE "keeps" DROP CONSTRAINT "keeps_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "user_keywords" DROP CONSTRAINT "user_keywords_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "keeps" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "color" text DEFAULT 'blue' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pin_hash" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pin_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "sort_order" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "config_revisions" ADD CONSTRAINT "config_revisions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_tasks" ADD CONSTRAINT "setup_tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keeps" ADD CONSTRAINT "keeps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_keywords" ADD CONSTRAINT "user_keywords_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_color_check" CHECK ("users"."color" in ('blue', 'red', 'purple', 'brown', 'green', 'gray'));--> statement-breakpoint
DELETE FROM "watch_events";--> statement-breakpoint
DELETE FROM "watch_states";--> statement-breakpoint
DELETE FROM "recommendation_logs";--> statement-breakpoint
DELETE FROM "recommendation_snapshots";--> statement-breakpoint
DELETE FROM "recommendation_hidden";--> statement-breakpoint
DELETE FROM "series_rules";--> statement-breakpoint
DELETE FROM "user_keywords";--> statement-breakpoint
DELETE FROM "keeps";--> statement-breakpoint
DELETE FROM "captures";--> statement-breakpoint
UPDATE "config_revisions" SET "created_by" = NULL;--> statement-breakpoint
UPDATE "setup_tasks" SET "created_by" = NULL;--> statement-breakpoint
UPDATE "cm_logos" SET "created_by" = NULL;--> statement-breakpoint
DELETE FROM "users";
