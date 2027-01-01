/**
 * mirakcの設定を作る入力（スナップショット）の型。
 *
 * DBの行をそのままコピーした値で、純粋関数に渡す。
 *
 * @module
 */
import type { ChannelType, PinnedTuner, TunerBand } from '../domain';

/**
 * スナップショットのマシン。numeric列はDBから文字列で来るので、呼び出し側でnumberにしておく
 */
export interface SnapshotHost {
  id: number;
  name: string;
  /** マシンの種類。localは録画サーバー自身、mirakcとmirakurunはネットワーク越しのマシン */
  kind: 'local' | 'mirakc' | 'mirakurun';
  /** localはnull */
  baseUrl: string | null;
  /** ほかの録画に譲る。trueのマシンへの受信の優先度を、ほかの録画ソフトより低くする（localでは使わない） */
  yieldToOthers: boolean;
  /**
   * マシン側で復号済みとして扱う（「復号する場所」と自動の判定から決めた値。hostDecodesUpstream）。trueなら受信をdecode=1にし、
   * mirakcのチューナーをdecoded: trueにする。localはいつもfalse。配置パターン4はoptions.upstreamDecodedで全マシンが復号済み
   */
  upstreamDecoded: boolean;
}

/** スナップショットのチューナー */
export interface SnapshotTuner {
  id: number;
  /** チューナーのあるマシンのID */
  hostId: number;
  name: string;
  /** 受けられる放送の区分 */
  band: TunerBand;
  /** 役割（全録、予約・視聴、使わない） */
  role: 'timeshift' | 'reserve' | 'unused';
  /** localのみ。Mustacheのテンプレートのまま */
  command: string | null;
  /** localのみ。BS・CSのアンテナへ給電する（受信コマンドに--lnbを付ける） */
  lnbPower?: boolean;
  /** 並び順（小さいほうが先） */
  sortOrder: number;
}

/** スナップショットの局 */
export interface SnapshotChannel {
  id: number;
  networkId: number;
  serviceId: number;
  /** mirakcのサービスID（network_id × 100000 + service_id） */
  mirakcServiceId: number;
  name: string;
  type: ChannelType;
  /** 物理チャンネル（GRの`27`、BSの`BS15_0`など） */
  channel: string;
  /** 同じ電波のまとまりを示すキー。同じ値の局は同じチューナーで受ける */
  transportGroup: string;
  /** 並び順（小さいほうが先） */
  sortOrder: number;
  /** 全録するか */
  timeshiftEnabled: boolean;
  /** DR（放送画質）を残す日数 */
  ringDays: number;
  /** 全録の録画先のID。未設定ならnull */
  ringStorageId: number | null;
  /** 実測のビットレート（GB毎時）。測っていなければnull */
  measuredGbPerHour: number | null;
}

/** スナップショットの保存先 */
export interface SnapshotStorage {
  id: number;
  name: string;
  /** 保存先の種類。ringは全録のリング、archiveは変換済みの保存先 */
  kind: 'ring' | 'archive';
  /** コンテナ内の絶対パス */
  path: string;
  /** 使用できるか */
  enabled: boolean;
}

/** 配置パターンで決まる、設定全体の項目 */
export interface MirakcConfigOptions {
  /**
   * ネットワーク越しのチューナーを取りに行くときのX-Mirakurun-Priorityの基準（既定0）。
   * 「ほかの録画に譲る」のマシンは、これとYIELD_PRIORITYの低いほうになる（remoteTunerPriorityOf）
   */
  remoteTunerPriority: number;
  /** 上流（Mirakurunなど）が復号するときtrue。配置パターン4 */
  upstreamDecoded: boolean;
}

/** mirakcの設定を作る入力。DBの行をそのままコピーした値 */
export interface MirakcSnapshot {
  hosts: SnapshotHost[];
  tuners: SnapshotTuner[];
  channels: SnapshotChannel[];
  storages: SnapshotStorage[];
  /** 配置パターンで決まる項目 */
  options: MirakcConfigOptions;
  /**
   * 今反映されている全録のチューナーの割り当て。全録の設定はこれを崩さずに作る（docs/design/timeshift-hot-change.md §4.2）。
   * 空またはなし（初めての反映、割り当て直し）なら、電波の名前順とチューナーの順番で決める
   */
  pinnedTuners?: readonly PinnedTuner[];
  /**
   * 今の全録のチューナー別のmirakcのポート（チューナー → ポート）。チューナー別のmirakcのポートは一度決めたら変えない
   * （変えるとチューナー別のmirakcの設定が変わり、その局の全録が途切れる。docs/design/timeshift-hot-change.md §4.3）
   */
  shardPorts?: readonly ShardPort[];
  /**
   * 今の全録のリング（直近の版のリングの計画の各局）。すでにあるリングは、チャンクの大きさと先頭と末尾の間の数を
   * 作ったときのまま引き継ぐ（変えるとdata-fileが作り直しになり、DR（放送画質）の過去分が消える）。
   * ts-fileのパスが同じリングを同じとみなす。なければ新しい大きさで作る
   */
  previousRings?: readonly PreviousRing[];
}

/** 今の全録のリングの、チャンクの大きさと先頭と末尾の間の数 */
export interface PreviousRing {
  /** リングのTSのファイルのパス。同じパスのリングを同じとみなす */
  tsFile: string;
  /** チャンク1つの大きさ（バイト） */
  chunkSize: number;
  /** 先頭と末尾の間の数（予備のチャンクの数） */
  numReserves: number;
  /** チャンクの数。残す日数が同じなら引き継ぐ */
  numChunks?: number;
  /** 作ったときの、DR（放送画質）を残す日数。古い版の計画にはない */
  ringDays?: number;
}

/** 全録のチューナー別のmirakcのポート */
export interface ShardPort {
  /** チューナーのID */
  tunerId: number;
  /** コンテナの中の待ち受けのポート */
  port: number;
}
