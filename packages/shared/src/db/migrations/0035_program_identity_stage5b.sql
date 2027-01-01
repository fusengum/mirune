-- 番組の番号の設計の段5b（docs/design/program-identity.md §6.2）。DBは変えない。
-- schemaから古い列・索引・一意の決まりの定義を外した（全列を読む書き方が、残った定義から古い列を読むため）。
-- drizzleの控え（meta/0035_snapshot.json）をschemaに合わせるための空の移行である。
-- 列・索引・一意の決まりを消すのは次のバージョン（段5c）。
SELECT 1;
