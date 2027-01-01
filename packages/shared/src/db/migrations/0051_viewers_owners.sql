CREATE TABLE "keep_owners" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "keep_owners_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"program_id" bigint NOT NULL,
	"user_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "keep_owners_program_user_unique" UNIQUE NULLS NOT DISTINCT("program_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "captures" ADD COLUMN "user_id" bigint;--> statement-breakpoint
ALTER TABLE "reservation_rules" ADD COLUMN "created_by" bigint;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "created_by" bigint;--> statement-breakpoint
ALTER TABLE "keep_owners" ADD CONSTRAINT "keep_owners_program_id_keeps_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."keeps"("program_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keep_owners" ADD CONSTRAINT "keep_owners_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "captures" ADD CONSTRAINT "captures_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservation_rules" ADD CONSTRAINT "reservation_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
INSERT INTO "keep_owners" ("program_id", "user_id", "created_at") SELECT "program_id", "user_id", "created_at" FROM "keeps";
