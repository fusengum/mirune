-- 0018が既定2で列を足し、0019が列の既定を1に改めたが、0018で埋まった既存の行は2のまま残った。
-- 0018と0019は同じ日に入り、利用者が画面で2にした行はないので、2を1に戻す（cm-detection.md 4.22の10）
UPDATE "workers" SET "cm_detect_concurrency" = 1 WHERE "cm_detect_concurrency" = 2;
