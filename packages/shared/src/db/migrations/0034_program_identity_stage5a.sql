-- 番組の番号の設計の段5a（docs/design/program-identity.md §6.2）。ひとつ前のバージョン（v0.7.0）が更新の間に書き続けても
-- 壊れない変更のみ：新しい列のnot null、古い列のnot nullと既定値を外す（新しいコードは古い列を書かない）。
-- 古い列・索引・一意の決まりは、v0.7.0が読み書きするので消さない（消すのは次のバージョン、段5b）。
-- v0.7.0は新しい列を必ず埋めるので、空の行はない（空があればこの文は失敗する）。

ALTER TABLE "program_media" ALTER COLUMN "recording_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "program_media" ALTER COLUMN "origin" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "program_media" ALTER COLUMN "origin" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "programs" ALTER COLUMN "mirakc_program_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "cm_analyses" ALTER COLUMN "recording_id" SET NOT NULL;