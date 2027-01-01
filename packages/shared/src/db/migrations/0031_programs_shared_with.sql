-- イベント共有で指している番組（サブチャンネルが本チャンネルと同じ放送をしている時間。docs/design/epg-sources.md §2.5）。
-- 取り込みのときに本チャンネルの番組の名前と内容を写し、検索と毎回予約では出さない
ALTER TABLE "programs" ADD COLUMN "shared_with_program_id" bigint;