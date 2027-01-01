-- programsへの書き込みのWALを減らす（docs/design/db-write-load.md §5）。

-- 検索用の文字列は、番組名・説明・詳しい内容が実際に変わったときだけ作り直す。値が同じなのにNEW.search_textを
-- 作り直して代入すると、古い値が圧縮されている行で「変わった」と見なされ、HOT更新にならない（GINへの入れ直しになる）。
-- 作った値が今と同じなら代入しない
CREATE OR REPLACE FUNCTION "programs_search_text"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  built text;
BEGIN
  IF TG_OP = 'UPDATE'
    AND NEW.name IS NOT DISTINCT FROM OLD.name
    AND NEW.description IS NOT DISTINCT FROM OLD.description
    AND NEW.extended IS NOT DISTINCT FROM OLD.extended THEN
    RETURN NEW;
  END IF;
  built := lower(normalize(
    NEW.name || E'\n' || coalesce(NEW.description, '') || E'\n' || coalesce((
      SELECT string_agg(coalesce(e->>'heading', '') || ' ' || coalesce(e->>'body', ''), E'\n')
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(NEW.extended) = 'array' THEN NEW.extended ELSE '[]'::jsonb END
      ) AS e
    ), ''),
    NFKC
  ));
  IF TG_OP = 'INSERT' OR built IS DISTINCT FROM OLD.search_text THEN
    NEW.search_text := built;
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint

-- 更新の多い表なので、ページに空きを残してHOT更新を通しやすくする（既存のページには効かない。配備のあとにVACUUM FULLで詰め直す）
ALTER TABLE "programs" SET (fillfactor = 85);--> statement-breakpoint

-- 外部キーの子側のインデックス（親の行を消すたびに、子の表を全部読まないように）
CREATE INDEX IF NOT EXISTS "captures_program_id_idx" ON "captures" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "captures_media_id_idx" ON "captures" USING btree ("media_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_program_id_idx" ON "jobs" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recommendation_logs_program_id_idx" ON "recommendation_logs" USING btree ("program_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recording_captions_source_media_id_idx" ON "recording_captions" USING btree ("source_media_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recording_telops_source_media_id_idx" ON "recording_telops" USING btree ("source_media_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recording_transcripts_source_media_id_idx" ON "recording_transcripts" USING btree ("source_media_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "watch_states_program_id_idx" ON "watch_states" USING btree ("program_id");