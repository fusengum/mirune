CREATE TABLE "captures" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "captures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"program_id" bigint,
	"media_id" bigint,
	"line_sec" double precision NOT NULL,
	"record_sec" double precision NOT NULL,
	"variant" text NOT NULL,
	"with_captions" boolean DEFAULT false NOT NULL,
	"file_name" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"size_bytes" bigint NOT NULL,
	"title" text NOT NULL,
	"channel_name" text NOT NULL,
	"program_start_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "captures_file_name_unique" UNIQUE("file_name"),
	CONSTRAINT "captures_variant_check" CHECK ("captures"."variant" in ('broadcast', 'converted'))
);
--> statement-breakpoint
ALTER TABLE "captures" ADD CONSTRAINT "captures_program_id_programs_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."programs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "captures" ADD CONSTRAINT "captures_media_id_program_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."program_media"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "captures_created_at_idx" ON "captures" USING btree ("created_at");