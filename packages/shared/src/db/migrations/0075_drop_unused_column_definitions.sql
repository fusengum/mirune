-- 使用しない列（users.nickname、keeps.user_id、jobs.log_path）の定義をschemaから外した。DBは変えない。
-- 全列を読む書き方（引数なしのselect、returning、挿入）が、残った定義から列を読み書きするため、列を消すより先に定義を外す。
-- drizzleの控え（meta/0075_snapshot.json）をschemaに合わせるための空の移行である。
-- 列と外部キー（keeps_user_id_users_id_fk）を消すのは次のバージョン（docs/development.md「マイグレーションの決まり」）。
SELECT 1;
