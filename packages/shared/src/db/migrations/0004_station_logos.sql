CREATE TABLE "station_logos" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "station_logos_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"network_id" integer NOT NULL,
	"logo_id" smallint NOT NULL,
	"logo_type" smallint NOT NULL,
	"logo_version" smallint NOT NULL,
	"png" "bytea" NOT NULL,
	"collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "station_logos_network_logo_type_unique" UNIQUE("network_id","logo_id","logo_type"),
	CONSTRAINT "station_logos_logo_type_check" CHECK ("station_logos"."logo_type" between 0 and 5)
);
--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "logo_id" smallint;