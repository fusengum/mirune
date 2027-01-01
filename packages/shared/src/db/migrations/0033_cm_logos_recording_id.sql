-- CMのロゴ（cm_logos）の元の録画を、録画の番号（recordings.id）で指す
-- （docs/design/cm-detection.md §4.28、docs/design/program-identity.md §9の段4の追い）。足すのみ。
-- source_recorder・source_record_idはnull可にし、次のバージョンで消す（予約で録った録画から作ったロゴでは空になる）。
-- 古いworkerが更新の間に作る行はsource_recording_idが空になるので、repairProgramIdentityが埋める。

ALTER TABLE "cm_logos" ALTER COLUMN "source_recorder" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cm_logos" ALTER COLUMN "source_record_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cm_logos" ADD COLUMN "source_recording_id" bigint;--> statement-breakpoint

-- 記録の番号から録画を引いて埋める
UPDATE "cm_logos" l SET "source_recording_id" = r."id"
FROM "recordings" r
WHERE r."mirakc_recorder" = l."source_recorder" AND r."mirakc_record_id" = l."source_record_id";--> statement-breakpoint

-- 当たる録画のない行（program-identity.md §6.1と同じく消す）。ただし、使用中・使い終わったロゴは、ロゴのデータ（lgd）が
-- あれば録画がなくても使える（CMの検出と前のロゴに戻す操作）ので、消さずに空のまま残す
DELETE FROM "cm_logos" WHERE "source_recording_id" IS NULL AND "status" NOT IN ('active', 'retired');--> statement-breakpoint

-- 確かめの結果の各項目にも録画の番号を持たせる（古い項目はrecorder・recordIdのまま読める）
UPDATE "cm_logos" l SET "checks" = (
  SELECT jsonb_agg(
    CASE WHEN r."id" IS NULL OR (e."c" -> 'recordingId') IS NOT NULL THEN e."c"
         ELSE e."c" || jsonb_build_object('recordingId', r."id") END
    ORDER BY e."ord")
  FROM jsonb_array_elements(l."checks") WITH ORDINALITY AS e("c", "ord")
  LEFT JOIN "recordings" r
    ON r."mirakc_recorder" = e."c" ->> 'recorder' AND r."mirakc_record_id" = (e."c" ->> 'recordId')::bigint
)
WHERE jsonb_typeof(l."checks") = 'array' AND jsonb_array_length(l."checks") > 0;--> statement-breakpoint

ALTER TABLE "cm_logos" ADD CONSTRAINT "cm_logos_source_recording_id_recordings_id_fk" FOREIGN KEY ("source_recording_id") REFERENCES "public"."recordings"("id") ON DELETE set null ON UPDATE no action;
