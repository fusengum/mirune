CREATE TABLE "recommendation_snapshots" (
	"user_id" bigint PRIMARY KEY NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"personal" boolean NOT NULL,
	"items" jsonb NOT NULL,
	"frequent" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "recommendation_snapshots" ADD CONSTRAINT "recommendation_snapshots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;