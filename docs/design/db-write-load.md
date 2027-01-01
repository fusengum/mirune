# DBの書き込みの量（WAL）を抑える

目標：2局の全録で、WALを1日2GB以下にする（SSDの書き込みの負担を抑える）。

## 1. 何が書き込みを増やすか

対策がないと、番組表の取り込みがWALの大半を占める。

- 10分ごとの取り込みで数万行を受け取るが、中身が変わるのはわずか（2局の全録での測定で約2%）。変化のない行まで書き直すと、WALは1日数十GBになる。HOTでない更新のたびに、検索用の索引（`programs_search_text_trgm_idx`、GIN）へ入れ直し、同じ値の`extended`（jsonb）もTOASTに書き直すためである。
- `fillSharedPrograms`が期間で絞らずにイベント共有の全行（測定で全体の22%）を見直すと、`programs`は放送済みも消さない決まり（`retention.md` §9）なので、行数に比例して重くなる。
- Postgresの設定が既定のままだと、チェックポイントが頻繁に走る（チェックポイントのあとの最初の書き込みは、ページ全体をWALに書くので、WALが増える）。

## 2. 書き込みを抑える対策

| 項目 | 内容 |
| --- | --- |
| 変化のない番組を更新しない | `upsertBroadcastPrograms`のUPDATEと`onConflictDoUpdate`に、「書く値のどれかが今の行と違う」条件を付ける。jsonbは`is distinct from`で値として比べる。録画の突き合わせ（`fillMissingProgramInfo`）も同じ条件で、埋めるものがなければ書かない |
| 突き合わせの録画の行 | `reconcile.ts`の`program_media`の書き込みは、値が変わらなければ書かない（終わった記録は、突き合わせのたびに同じ値になる） |
| `fillSharedPrograms` | 終わって24時間以内と、これからの番組だけを見直す（`epg-sources.md` §2.5） |
| Postgresの設定 | `deploy/compose.yml`：`shared_buffers`（既定512MB）、`max_wal_size`（既定4GB）、`checkpoint_timeout=15min`、`wal_compression=lz4`、`log_temp_files=100MB`、`log_autovacuum_min_duration=1s`。`shared_buffers`と`max_wal_size`は`deploy/.env`の`MIRUNE_PG_SHARED_BUFFERS`・`MIRUNE_PG_MAX_WAL_SIZE`で変える |
| `pg_stat_statements` | `shared_preload_libraries`で読み込み、`track=top`。拡張はマイグレーション（`0064_pg_stat_statements`）で作る |
| コンテナのログ | 全サービスのjson-fileを、10MBを3つで回転する（`deploy/compose.yml`の`x-logging`） |

## 3. 書き込みを調べる

配備のあと、SQLごとの書き込みを見る。

```sql
select left(query, 80) as query, calls, rows,
       pg_size_pretty(wal_bytes) as wal, shared_blks_dirtied
from pg_stat_statements
order by wal_bytes desc
limit 20;
```

`pg_stat_statements_reset()`で数え直す。WALの総量は`pg_stat_wal`の`wal_bytes`と、`pg_current_wal_lsn()`の差で見る。

## 4. ほかの書き込みの洗い出し（直していない候補）

定期的に書く所のうち、次は直していない。

- `jobs-mirror.ts`の変換の進み具合：`progress`のたびに（5秒おき）`jobs.metrics`を更新する。変換中の1本あたり1日約1万7千回。1行で小さいが、割合が前と同じなら書かない、書く間隔を延ばす（15〜30秒）の余地がある。
- `host-health.ts`：確認のたびに（60秒おき）、応答した`tuner_hosts`の`status`・`last_seen_at`を更新する。1台あたり1日1,440回。`status`が変わらないなら`last_seen_at`は数分おきでよい（画面の「最後に応答した時刻」の粒度に関わる）。
- `usePositionSave.ts`の続きの位置：再生中、10秒おきに`watch_states`を保存する（2秒以上動いたときだけ）。再生1本あたり1時間で360回。間隔を延ばせるが、再開の位置の精度に関わる。
- 変換のたびの`channel_health`の追加、`storages.used_bytes`の更新：番組の変換ごとに1回で、量は少ない。
- 全録の突き合わせ（`reconcile.ts`）の`jobs`・`program_media`のそのほかの更新：変化があるときだけ書いている。
- BullMQ（Redis）のジョブの進み具合・状況の書き込みはRedisで、WALではない。

`pg_stat_statements`の結果を見て、上の候補と、ここにない書き込みを順に判断する。

## 5. `programs`のHOT更新を通す

取り込みのUPDATEがHOTにならないと、インデックスとGINへの入れ直しがWALの大半になる。次のようにする。

| 対策 | 理由 |
| --- | --- |
| `audios`を一定の順に並べて書く（`program-info.ts`の`sortAudios`。主音声が先、次に`componentTag`・`componentType`・言語） | mirakcが返す音声の並びは読むたびに入れ替わり、中身が同じ番組を「変わった」と判定して書き直すため |
| 中身が変わった行でも、同じ値の`description`・`extended`・`video`・`audios`は今の値を返す（`epg-import.ts`の`keepSame`） | 同じ値をSETすると、トリガーが`search_text`を作り直し、圧縮された古い値と「違う」と判定されてHOTにならない。同じ値のjsonbはTOASTにも書き直す |
| `programs_search_text()`は、番組名・説明・詳しい内容が実際に変わったときだけ作り直し、作った値が今と同じなら代入しない | 上と同じ。UPDATEの枝で何もしなければ、`search_text`は古い値のバイト列のまま残りHOTの判定が通る |
| `programs`のfillfactorを85にする | 満杯のページでは、新しい行が別のページに入りHOTにならない。設定は、そのあとに書かれるページから効く。既存のページは、VACUUM FULLで詰め直す（マイグレーションにはVACUUMを入れない） |
| 外部キーの子側のインデックスを8本持つ（`jobs.program_id`、`watch_states.program_id`、`recommendation_logs.program_id`、`captures.program_id`・`media_id`、`recording_captions`・`recording_transcripts`・`recording_telops`の`source_media_id`） | ないと、番組の片づけで親の行を消すたびに、子の表を全部読む（1行あたり約220バッファ） |

効果は、§3のSQLと`pg_stat_user_tables`の`n_tup_hot_upd`の割合で測る。割合を見てfillfactor（80〜90）を決め直せる。

## 6. `last_seen_at`を持たず、消えた番組にのみ時刻を付ける

「まだ番組表に載っている」という、ほとんどの行で変わらない事実を、これからの全番組（数万行）に定期的に書くと、それだけでWALの最大の項目になる。そのため、番組情報から消えた番組にだけ`programs.missing_since`を付ける。書くのは編成が変わった行だけになる。片づけの条件は`retention.md` §9。行を別の表に出す方式は、全行の定期的な更新が残るので取らない。
