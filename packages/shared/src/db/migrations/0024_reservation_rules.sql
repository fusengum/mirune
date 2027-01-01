CREATE TABLE "reservation_rules" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reservation_rules_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"series_id" bigint,
	"keyword" text,
	"channel_id" bigint,
	"genre_lv1" smallint,
	"keep_after" boolean DEFAULT false NOT NULL,
	"priority" smallint DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reservation_rules_kind_check" CHECK ("reservation_rules"."kind" in ('series', 'keyword')),
	CONSTRAINT "reservation_rules_series_check" CHECK (("reservation_rules"."kind" = 'series') = ("reservation_rules"."series_id" is not null)),
	CONSTRAINT "reservation_rules_keyword_check" CHECK (("reservation_rules"."kind" = 'keyword') = ("reservation_rules"."keyword" is not null)),
	CONSTRAINT "reservation_rules_priority_check" CHECK ("reservation_rules"."priority" between 1 and 2)
);
--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "rule_id" bigint;--> statement-breakpoint
ALTER TABLE "reservation_rules" ADD CONSTRAINT "reservation_rules_series_id_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservation_rules" ADD CONSTRAINT "reservation_rules_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reservation_rules_series_unique" ON "reservation_rules" USING btree ("series_id") WHERE "reservation_rules"."kind" = 'series';--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_rule_id_reservation_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."reservation_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reservations_rule_id_idx" ON "reservations" USING btree ("rule_id");