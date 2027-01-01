-- SQLごとの実行回数・書いたWAL・汚したブロックを見る（compose.ymlのpostgresがshared_preload_librariesで読み込む）
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
