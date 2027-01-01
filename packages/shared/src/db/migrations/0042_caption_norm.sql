DROP INDEX "caption_lines_text_trgm_idx";--> statement-breakpoint
ALTER TABLE "caption_lines" ADD COLUMN "norm" text GENERATED ALWAYS AS (lower(normalize(text, NFKC))) STORED;--> statement-breakpoint
CREATE INDEX "caption_lines_norm_trgm_idx" ON "caption_lines" USING gin ("norm" gin_trgm_ops);