ALTER TABLE "users" ADD COLUMN "captions_on" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "guide_scope" text DEFAULT 'timeshift' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "guide_width" text DEFAULT 'normal' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_guide_scope_check" CHECK ("users"."guide_scope" in ('timeshift', 'all'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_guide_width_check" CHECK ("users"."guide_width" in ('normal', 'narrow'));