-- 番組の番号の設計の段5c（docs/design/program-identity.md §6.2）。古い列・索引・一意の決まりを消し、programs.idの連番をalwaysにする。
-- 段5b（v0.9.0）でschemaから定義を外してあるので、v0.9.0のコードはこれらを読まず書かない。
DROP INDEX "program_media_broadcast_record_unique";--> statement-breakpoint
DROP INDEX "program_media_converted_record_unique";--> statement-breakpoint
DROP INDEX "program_media_reservation_id_idx";--> statement-breakpoint
ALTER TABLE "program_media" DROP CONSTRAINT "program_media_origin_check";--> statement-breakpoint
ALTER TABLE "program_media" DROP COLUMN "mirakc_recorder";--> statement-breakpoint
ALTER TABLE "program_media" DROP COLUMN "mirakc_record_id";--> statement-breakpoint
ALTER TABLE "program_media" DROP COLUMN "reservation_id";--> statement-breakpoint
ALTER TABLE "program_media" DROP COLUMN "origin";--> statement-breakpoint
DROP INDEX "cm_analyses_program_id_idx";--> statement-breakpoint
ALTER TABLE "cm_analyses" DROP CONSTRAINT "cm_analyses_record_logo_unique";--> statement-breakpoint
ALTER TABLE "cm_analyses" DROP CONSTRAINT "cm_analyses_program_id_programs_id_fk";--> statement-breakpoint
ALTER TABLE "cm_analyses" DROP COLUMN "mirakc_recorder";--> statement-breakpoint
ALTER TABLE "cm_analyses" DROP COLUMN "mirakc_record_id";--> statement-breakpoint
ALTER TABLE "cm_analyses" DROP COLUMN "program_id";--> statement-breakpoint
ALTER TABLE "cm_logos" DROP COLUMN "source_recorder";--> statement-breakpoint
ALTER TABLE "cm_logos" DROP COLUMN "source_record_id";--> statement-breakpoint
ALTER TABLE "programs" ALTER COLUMN "id" SET GENERATED ALWAYS;
