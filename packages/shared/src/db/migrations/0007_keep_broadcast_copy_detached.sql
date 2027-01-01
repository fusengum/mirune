ALTER TABLE "program_media" DROP CONSTRAINT "program_media_status_check";--> statement-breakpoint
ALTER TABLE "keeps" ALTER COLUMN "keep_broadcast" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "keeps" ADD COLUMN "broadcast_copy" text;--> statement-breakpoint
ALTER TABLE "keeps" ADD COLUMN "broadcast_copy_percent" smallint;--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "detached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "program_media" ADD COLUMN "data_path" text;--> statement-breakpoint
ALTER TABLE "keeps" ADD CONSTRAINT "keeps_broadcast_copy_percent_check" CHECK ("keeps"."broadcast_copy_percent" is null or "keeps"."broadcast_copy_percent" between 0 and 100);--> statement-breakpoint
ALTER TABLE "keeps" ADD CONSTRAINT "keeps_broadcast_copy_check" CHECK ("keeps"."broadcast_copy" is null or "keeps"."broadcast_copy" in ('pending', 'copying', 'copied', 'missed', 'failed'));--> statement-breakpoint
ALTER TABLE "program_media" ADD CONSTRAINT "program_media_status_check" CHECK (("program_media"."kind" = 'broadcast' and "program_media"."status" in ('recording', 'available', 'overwritten', 'copied', 'detached')) or ("program_media"."kind" = 'converted' and "program_media"."status" in ('queued', 'extracting', 'encoding', 'verifying', 'ready', 'expired', 'deleted', 'failed')));--> statement-breakpoint
-- すでに残している番組も、放送画質を残す対象にする（残した番組は既定で放送画質も残す）。
-- 放送画質がまだ残っていれば待ち、なければ上書き済みで残せなかったものとする
UPDATE "keeps" SET "keep_broadcast" = true, "broadcast_copy" = CASE
  WHEN EXISTS (
    SELECT 1 FROM "program_media" m
    WHERE m."program_id" = "keeps"."program_id" AND m."kind" = 'broadcast' AND m."status" = 'copied'
  ) THEN 'copied'
  WHEN EXISTS (
    SELECT 1 FROM "program_media" m
    WHERE m."program_id" = "keeps"."program_id" AND m."kind" = 'broadcast'
      AND m."status" IN ('recording', 'available', 'detached')
  ) THEN 'pending'
  ELSE 'missed'
END;
