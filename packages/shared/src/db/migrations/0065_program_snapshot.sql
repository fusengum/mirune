ALTER TABLE "program_likes" DROP CONSTRAINT "program_likes_program_id_programs_id_fk";
--> statement-breakpoint
ALTER TABLE "watch_events" DROP CONSTRAINT "watch_events_program_id_programs_id_fk";
--> statement-breakpoint
ALTER TABLE "program_likes" ADD COLUMN "program_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "watch_events" ADD COLUMN "program_snapshot" jsonb;--> statement-breakpoint
-- 番組の行が消えても、おすすめの学習を続けられるように、再生の記録とスキに、その時点の番組の特徴を写しておく。
-- 計算が番組の行から読んでいるもの：シリーズ、局、題名、長さ、ジャンル、拡張形式（出演者）、開始
CREATE FUNCTION "program_snapshot_of"(pid bigint) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'seriesId', p."series_id",
    'channelId', p."channel_id",
    'name', p."name",
    'durationMs', p."duration_ms",
    'genres', p."genres",
    'extended', p."extended",
    'startAt', p."start_at"
  ) FROM "programs" p WHERE p."id" = pid
$$;--> statement-breakpoint
CREATE FUNCTION "copy_program_snapshot"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."program_snapshot" IS NULL THEN
    NEW."program_snapshot" := "program_snapshot_of"(NEW."program_id");
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "watch_events_program_snapshot"
  BEFORE INSERT ON "watch_events"
  FOR EACH ROW EXECUTE FUNCTION "copy_program_snapshot"();--> statement-breakpoint
CREATE TRIGGER "program_likes_program_snapshot"
  BEFORE INSERT ON "program_likes"
  FOR EACH ROW EXECUTE FUNCTION "copy_program_snapshot"();--> statement-breakpoint
UPDATE "watch_events" SET "program_snapshot" = "program_snapshot_of"("program_id") WHERE "program_snapshot" IS NULL;--> statement-breakpoint
UPDATE "program_likes" SET "program_snapshot" = "program_snapshot_of"("program_id") WHERE "program_snapshot" IS NULL;
