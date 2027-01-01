-- 番組の行ごとの「最後に見た時刻」をやめ、番組情報から消えた番組にだけ時刻を付ける（docs/design/db-write-load.md §6）。
-- 消えてからの日数は、このあとの取り込みから数え直す
ALTER TABLE "programs" ADD COLUMN "missing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "programs" DROP COLUMN "last_seen_at";
