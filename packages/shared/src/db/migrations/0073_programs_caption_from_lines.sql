-- 番組の字幕ありを、取り出した字幕の行の数で決め直す。取り出した番組は1行以上でtrue、0行やnoneでfalse
UPDATE "programs" SET "has_caption" = EXISTS (
  SELECT 1 FROM "recordings" r
  JOIN "recording_captions" rc ON rc."recording_id" = r."id"
  WHERE r."program_id" = "programs"."id" AND rc."status" = 'done' AND rc."line_count" > 0
)
WHERE "id" IN (
  SELECT r."program_id" FROM "recordings" r
  JOIN "recording_captions" rc ON rc."recording_id" = r."id"
  WHERE rc."status" IN ('done', 'none')
);
--> statement-breakpoint
-- 取り出していない番組で、字幕の流れがあるだけでtrueにしていたものは不明に戻す（画面は番組名の[字]で決める）
UPDATE "programs" SET "has_caption" = NULL
WHERE "has_caption" = true AND "id" NOT IN (
  SELECT r."program_id" FROM "recordings" r
  JOIN "recording_captions" rc ON rc."recording_id" = r."id"
  WHERE rc."status" IN ('done', 'none')
);
