/**
 * coordinatorの各処理が受け取る依存（DB、Redis、キュー、mirakcのクライアント、ディレクトリの設定）と、時間の定数。
 *
 * @module
 */
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Database } from '@mirune/shared/db';
import type { MirakcClient, fetchUpstreamPrograms, probeStreamDecode } from '@mirune/shared/mirakc';
import type { MiruneQueues } from '@mirune/shared/queue';
import type { ExportTargets } from '../../adapters/export-target';
import type { PgTools } from '../../adapters/pg-backup';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';

/** coordinatorの各処理が使うもの。テストでは本物のPostgres・Redisとモックのmirakcをつなぐ */
export interface Deps {
  /** Postgresのクライアント */
  db: Database;
  /** 全録用のmirakc Aのクライアント */
  client: MirakcClient;
  /** 予約・視聴用のmirakc B。なければ番組情報はAの分だけ取り込む */
  clientB?: MirakcClient;
  /** 変換ジョブのペイロードに入れる、encoderから見たmirakc AのURL */
  mirakcABaseUrl: string;
  /** BullMQのキュー */
  queues: MiruneQueues;
  /** Redisのクライアント */
  redis: Redis;
  /** ロガー */
  log: Logger;
  /** 現在時刻を返す関数（テストで差し替える） */
  now: () => Date;
  /**
   * 変換済みの保存先のルート（`MIRUNE_ARCHIVE_ROOT`）。自動削除は、保存先（storages）の下であることに加えて、
   * このルートの下にあるファイルしか消さない（リングなど別の領域に触らないための二重の確認）
   */
  archiveRoot: string;
  /**
   * 全録のリングのルート（`MIRUNE_RING_ROOT`）。全録から外した局のリング（`orphan/`に移したもの）を読み、期間が過ぎたら
   * 削除する。削除するのは、このルートの下の`orphan/`にある、タイムスタンプつきのリングのファイルのみ
   */
  ringRoot: string;
  /**
   * mirakc Aの状態ディレクトリ（`MIRUNE_MIRAKC_A_DIR`）。healthが、設定の反映中か（`reload`、`next/`、`apply-result`）と、
   * 記録の立て直しの結果（`repair-*.result`）を読むのに使う。未指定ならそれらを見ない
   */
  mirakcStateDir?: string;
  /** mirakc Bの状態ディレクトリ（`MIRUNE_MIRAKC_B_DIR`）。設定の反映でBの設定を`next/`に置く。未指定ならBは反映しない */
  mirakcBStateDir?: string;
  /**
   * パスのファイルシステムの識別子（`stat`の`dev`。なければ`null`）を返す関数。保存先がつながっているかの確認（`storage-mounts.ts`）が使う。
   * テストで差し替える。既定は本物のstat
   */
  fsDev?: (path: string) => Promise<number | null>;
  /**
   * 保存先のマーカーの確認。録画用のディスクが外れているあいだ、ルートのディスクへ書かず、ファイルが見えないのを
   * 「消えた」と見なさないために、保存先に書く・消す・突き合わせる前に確かめる（`docs/design/installer.md` §17.3）。
   * なければ（テストなど）確認しない
   */
  storageGuard?: StorageMarkerGuard;
  /** 書き出し先の操作。なければ（書き出し用の置き場所がない）、録画の書き出しを積まない */
  exportTargets?: ExportTargets;
  /** このMiruneのインストールのID。書き出し先の目印と照合する */
  installId?: string;
  /** coordinatorを止めるシグナル。設定の反映の待ちを途中でやめる */
  stopSignal?: AbortSignal;
  /** mirakc-aribの実行ファイルのパス。なければ局ロゴを集めない（番組表はロゴなしのまま） */
  mirakcAribPath?: string;
  /**
   * 設定と番組情報（DB）の毎日のバックアップ。`dir`はバックアップの保存先（`MIRUNE_BACKUP_DIR`。DBと別のディスク）、
   * `databaseUrl`は`pg_dump`が使う接続（環境変数で渡し、引数やログには出さない）。未指定ならバックアップのジョブを登録しない
   */
  backup?: { dir: string; databaseUrl: string; tools: PgTools };
  /**
   * 復号する場所の自動の判定（ネットワーク越しのマシンの放送を数秒受ける）。テストで差し替える。既定は本物（probeStreamDecode）
   */
  probeStreamDecode?: typeof probeStreamDecode;
  /** ネットワーク越しのマシンの番組情報を読む関数（番組表の元。`docs/design/epg-sources.md` §2.1）。テストで差し替える。既定は本物 */
  fetchUpstreamPrograms?: typeof fetchUpstreamPrograms;
}

/** 1時間（ミリ秒） */
export const HOUR_MS = 3_600_000;
/** 1日（ミリ秒） */
export const DAY_MS = 24 * HOUR_MS;
