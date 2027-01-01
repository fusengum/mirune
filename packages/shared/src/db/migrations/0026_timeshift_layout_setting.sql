-- 全録の形（mirakc.timeshift_layout。docs/design/timeshift-hot-change.md §4.10）。既定はチューナー別のmirakcの形（shards）で、
-- 新しく入れる環境はそのままチューナー別のmirakcの形で始める。すでに使っている環境（全録の設定の版、全録用のチューナー、全録する局の
-- どれかがある）は、1プロセスの形（single）のまま残し、更新のコマンドの移行（--migrate-timeshift）でチューナー別のmirakcの形に移す。
INSERT INTO "settings" ("key", "value")
SELECT 'mirakc.timeshift_layout', to_jsonb('single'::text)
WHERE EXISTS (SELECT 1 FROM "config_revisions" WHERE "target" = 'mirakc_a')
   OR EXISTS (SELECT 1 FROM "tuners" WHERE "role" = 'timeshift')
   OR EXISTS (SELECT 1 FROM "channels" WHERE "timeshift_enabled")
ON CONFLICT ("key") DO NOTHING;
