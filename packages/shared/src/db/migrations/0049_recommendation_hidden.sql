CREATE TABLE "recommendation_hidden" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "recommendation_hidden_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"unit_key" text NOT NULL,
	"show_key" text,
	"name" text NOT NULL,
	"channel_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recommendation_hidden_user_unit_unique" UNIQUE("user_id","unit_key")
);
--> statement-breakpoint
ALTER TABLE "recommendation_hidden" ADD CONSTRAINT "recommendation_hidden_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;