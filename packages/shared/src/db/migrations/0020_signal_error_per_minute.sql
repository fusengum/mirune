-- ドロップとエラーの通知の基準を、「1番組の件数（notify.signal_error_threshold、既定100）」から
-- 「1分あたりの件数（notify.signal_error_per_minute、既定5）」に替える。単位が違うので、前の値は引き継がず既定に移す
-- （前の値を1分あたりに読み替えると、100なら通知が止まってしまう）。前の値の行は消す。
INSERT INTO "settings" ("key", "value")
SELECT 'notify.signal_error_per_minute', to_jsonb(5)
WHERE EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'notify.signal_error_threshold')
ON CONFLICT ("key") DO NOTHING;--> statement-breakpoint
DELETE FROM "settings" WHERE "key" = 'notify.signal_error_threshold';
