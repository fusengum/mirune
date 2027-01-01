-- 検索（番組名・説明・詳しい内容）とシリーズの判定のための変更。
-- 番組名・説明の個別の trigram 索引は、検索用の 1 本（search_text）に置き換える。
DROP INDEX "programs_name_trgm_idx";--> statement-breakpoint
DROP INDEX "programs_description_trgm_idx";--> statement-breakpoint
ALTER TABLE "programs" ADD COLUMN "search_text" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "series" ADD COLUMN "norm_name" text;--> statement-breakpoint
ALTER TABLE "series" ADD COLUMN "weekday" smallint;--> statement-breakpoint
ALTER TABLE "series" ADD COLUMN "weekdays" smallint;--> statement-breakpoint
ALTER TABLE "series" ADD COLUMN "slot_minute" smallint;--> statement-breakpoint

-- 検索用の文字列：番組名・説明・詳しい内容（拡張形式の見出しと本文）を NFKC にして小文字にする。
-- 全角の英数字と半角の違いを越えて探せるようにするため。取り込みと録画の突き合わせのどちらの経路で書かれても、
-- 同じ作り方になるよう、アプリではなくトリガーで作る（検索語の側も、アプリで NFKC・小文字にしてから比べる）。
CREATE FUNCTION "programs_search_text"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.search_text := lower(normalize(
    NEW.name || E'\n' || coalesce(NEW.description, '') || E'\n' || coalesce((
      SELECT string_agg(coalesce(e->>'heading', '') || ' ' || coalesce(e->>'body', ''), E'\n')
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(NEW.extended) = 'array' THEN NEW.extended ELSE '[]'::jsonb END
      ) AS e
    ), ''),
    NFKC
  ));
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "programs_search_text"
  BEFORE INSERT OR UPDATE OF "name", "description", "extended" ON "programs"
  FOR EACH ROW EXECUTE FUNCTION "programs_search_text"();--> statement-breakpoint
-- 既存の番組の分を作る（索引は作る前なので速い）
UPDATE "programs" SET "name" = "name";--> statement-breakpoint

-- 放送の番組情報のシリーズの判定キーに局を含める（シリーズの ID は局の中でだけ一意）。
-- 局が違うのに同じ ID で結びついていた番組は、結びつきを外して、番組名で判定し直す（取り込みが埋める）
UPDATE "series" SET "key" = 'eit:' || "channel_id" || ':' || substr("key", 5)
  WHERE "basis" = 'eit_series' AND "key" ~ '^eit:[0-9]+$';--> statement-breakpoint
UPDATE "programs" p SET "series_id" = NULL, "series_basis" = NULL
  FROM "series" s WHERE p."series_id" = s."id" AND s."channel_id" <> p."channel_id";--> statement-breakpoint

CREATE INDEX "programs_search_text_trgm_idx" ON "programs" USING gin ("search_text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "programs_series_id_start_at_idx" ON "programs" USING btree ("series_id","start_at");--> statement-breakpoint
CREATE INDEX "series_channel_id_norm_name_idx" ON "series" USING btree ("channel_id","norm_name");--> statement-breakpoint
CREATE INDEX "series_rules_user_id_idx" ON "series_rules" USING btree ("user_id");
