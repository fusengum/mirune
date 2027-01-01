ALTER TABLE "programs" ALTER COLUMN "has_caption" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "programs" ALTER COLUMN "has_caption" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "video" jsonb;
--> statement-breakpoint
-- 字幕の有無は、これまで取り込みが埋めていなかった（常に false）。不明に戻す
UPDATE "programs" SET "has_caption" = NULL;--> statement-breakpoint
-- 拡張形式の番組情報を、見出しの順を保てる配列 [{ heading, body }] にする。
-- 既存の行は jsonb の連想配列で順が失われているので、キーの並びのまま。次の取り込みで放送の順に直る
UPDATE "programs" SET "extended" = (
  SELECT coalesce(jsonb_agg(jsonb_build_object('heading', e.key, 'body', e.value)), 'null'::jsonb)
  FROM jsonb_each_text("programs"."extended") AS e
  WHERE btrim(e.value) <> ''
) WHERE jsonb_typeof("extended") = 'object';--> statement-breakpoint
UPDATE "programs" SET "extended" = NULL WHERE "extended" = 'null'::jsonb;
