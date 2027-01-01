CREATE TABLE "recommendation_logs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "recommendation_logs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"program_id" bigint NOT NULL,
	"day" date NOT NULL,
	"rank" integer NOT NULL,
	"score" double precision NOT NULL,
	"reason_kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recommendation_logs_day_unique" UNIQUE("user_id","day","program_id")
);
--> statement-breakpoint
CREATE TABLE "watch_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "watch_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" bigint NOT NULL,
	"program_id" bigint NOT NULL,
	"play_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"entry" text NOT NULL,
	"ending" text NOT NULL,
	"last_position_ms" integer DEFAULT 0 NOT NULL,
	"watched_ms" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watch_events_play_unique" UNIQUE("user_id","play_id"),
	CONSTRAINT "watch_events_entry_check" CHECK ("watch_events"."entry" in ('guide', 'search', 'home', 'programs', 'recommend', 'next', 'series', 'reservations', 'captures', 'other')),
	CONSTRAINT "watch_events_ending_check" CHECK ("watch_events"."ending" in ('completed', 'partial', 'marked_watched'))
);
--> statement-breakpoint
ALTER TABLE "recommendation_logs" ADD CONSTRAINT "recommendation_logs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendation_logs" ADD CONSTRAINT "recommendation_logs_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_events" ADD CONSTRAINT "watch_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_events" ADD CONSTRAINT "watch_events_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recommendation_logs_day_idx" ON "recommendation_logs" USING btree ("day");--> statement-breakpoint
CREATE INDEX "watch_events_started_idx" ON "watch_events" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "watch_events_program_idx" ON "watch_events" USING btree ("program_id");