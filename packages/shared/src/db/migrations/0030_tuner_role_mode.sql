-- チューナーの用途の決め方（tuners.role_mode。docs/design/settings-rethink.md §6）。既定は自動（auto）で、新しく入れる環境は
-- そのまま自動で始める。すでに使っている環境（全録の設定の版、全録用のチューナー、全録する局のどれかがある）は、今の使い方を
-- 変えないよう手動（manual）のまま残し、設定の「チューナー」で自動に切り替える。
INSERT INTO "settings" ("key", "value")
SELECT 'tuners.role_mode', to_jsonb('manual'::text)
WHERE EXISTS (SELECT 1 FROM "config_revisions" WHERE "target" = 'mirakc_a')
   OR EXISTS (SELECT 1 FROM "tuners" WHERE "role" = 'timeshift')
   OR EXISTS (SELECT 1 FROM "channels" WHERE "timeshift_enabled")
ON CONFLICT ("key") DO NOTHING;
