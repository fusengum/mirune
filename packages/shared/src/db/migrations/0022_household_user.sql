-- 利用者の行を、このMiruneでひとつの行（鍵household、表示名「家族」）にまとめる（docs/design/plain-server.md §5）。
-- 残す行は、管理者のうちidが最小の行（いなければidが最小の行）。ほかの行の記録を移してから消す。
CREATE TEMP TABLE "mirune_household_keep" AS
SELECT "id" FROM "users" ORDER BY "is_admin" DESC, "id" ASC LIMIT 1;
--> statement-breakpoint
INSERT INTO "watch_states" ("user_id", "program_id", "position_ms", "finished", "created_at", "updated_at")
SELECT DISTINCT ON (w."program_id") k."id", w."program_id", w."position_ms", w."finished", w."created_at", w."updated_at"
FROM "watch_states" w CROSS JOIN "mirune_household_keep" k
WHERE w."user_id" <> k."id"
ORDER BY w."program_id", w."updated_at" DESC
ON CONFLICT ("user_id", "program_id") DO UPDATE SET
  "position_ms" = excluded."position_ms",
  "finished" = excluded."finished",
  "updated_at" = excluded."updated_at"
WHERE excluded."updated_at" > "watch_states"."updated_at";
--> statement-breakpoint
INSERT INTO "series_rules" ("series_id", "user_id", "always_keep", "created_at", "updated_at")
SELECT s."series_id", k."id", bool_or(s."always_keep"), min(s."created_at"), max(s."updated_at")
FROM "series_rules" s CROSS JOIN "mirune_household_keep" k
WHERE s."user_id" <> k."id"
GROUP BY s."series_id", k."id"
ON CONFLICT ("series_id", "user_id") DO UPDATE SET
  "always_keep" = "series_rules"."always_keep" OR excluded."always_keep",
  "updated_at" = greatest("series_rules"."updated_at", excluded."updated_at");
--> statement-breakpoint
INSERT INTO "user_keywords" ("user_id", "keyword")
SELECT DISTINCT k."id", u."keyword"
FROM "user_keywords" u CROSS JOIN "mirune_household_keep" k
WHERE u."user_id" <> k."id"
ON CONFLICT ("user_id", "keyword") DO NOTHING;
--> statement-breakpoint
DELETE FROM "watch_states" WHERE "user_id" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
DELETE FROM "series_rules" WHERE "user_id" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
DELETE FROM "user_keywords" WHERE "user_id" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
UPDATE "keeps" SET "user_id" = (SELECT "id" FROM "mirune_household_keep")
WHERE "user_id" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
UPDATE "config_revisions" SET "created_by" = (SELECT "id" FROM "mirune_household_keep")
WHERE "created_by" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
UPDATE "setup_tasks" SET "created_by" = (SELECT "id" FROM "mirune_household_keep")
WHERE "created_by" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
UPDATE "cm_logos" SET "created_by" = (SELECT "id" FROM "mirune_household_keep")
WHERE "created_by" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
DELETE FROM "users" WHERE "id" <> (SELECT "id" FROM "mirune_household_keep");
--> statement-breakpoint
-- 残す行をこのMiruneの行にする。前のログイン名と表示名（Tailscaleのもの）は残さない。再生の既定などはそのまま引き継ぐ
UPDATE "users" SET "login" = 'household', "display_name" = '家族', "nickname" = NULL;
--> statement-breakpoint
INSERT INTO "users" ("login", "display_name") VALUES ('household', '家族') ON CONFLICT ("login") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "is_admin";
--> statement-breakpoint
DROP TABLE "mirune_household_keep";
