ALTER TABLE "users" ADD COLUMN "role" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_role_check" CHECK ("users"."role" in ('admin', 'standard'));--> statement-breakpoint
-- 既存のユーザーのうち、いちばん古い（番号が最小の）1人を管理者にする（docs/design/users.md §20.5）。PINがなければ、次の操作で設定を求める
UPDATE "users" SET "role" = 'admin' WHERE "id" = (SELECT min("id") FROM "users");
