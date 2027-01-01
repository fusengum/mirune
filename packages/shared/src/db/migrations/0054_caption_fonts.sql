CREATE TABLE "caption_fonts" (
	"kind" text PRIMARY KEY NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caption_fonts_kind_check" CHECK ("caption_fonts"."kind" in ('maru', 'futo', 'gothic'))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "caption_font" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_caption_font_check" CHECK ("users"."caption_font" is null or "users"."caption_font" in ('maru', 'futo', 'gothic', 'bundled'));