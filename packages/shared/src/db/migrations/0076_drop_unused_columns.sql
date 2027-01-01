-- 0075でschemaから定義を外した、使用しない列（users.nickname、keeps.user_id、jobs.log_path）と外部キーを削除する。
-- 0075のバージョンのプログラムはこの列を読み書きしないので、更新の間に古いweb・workerが動作していても影響しない。
ALTER TABLE "keeps" DROP CONSTRAINT IF EXISTS "keeps_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "keeps" DROP COLUMN IF EXISTS "user_id";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN IF EXISTS "nickname";--> statement-breakpoint
ALTER TABLE "jobs" DROP COLUMN IF EXISTS "log_path";
