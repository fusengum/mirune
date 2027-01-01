/**
 * 初期設定ウィザードのうち、ブラウザ（手順の部品）とサーバーが同じものを使う純粋な部分。
 *
 * DBにはつながない（クライアントの部品はここから読む。`lib/setup.ts`はDBにつなぐのでサーバー専用）。
 *
 * @see docs/design/setup-wizard.md
 * @module
 */
import {
  type ChannelType,
  type DecodePlaceTuner,
  type HostDecodeInput,
  type PlanChannel,
  type PlanTuner,
  type ScanFoundChannel,
  type SetupChannelDraft,
  type SetupDraft,
  type SetupState,
  type SetupTaskView,
  planTuners,
  decodePlaces,
} from '@mirune/shared/domain';
import type { DetectedDevices } from './detected-devices';
import type { EncodingSettings } from './settings-encoding';
import type { NotifySettings } from './settings-notify';
import type { RecordingSettings } from './settings-recording';

/** 残す時間帯の「1日中」（24ビットすべて） */
export const ALL_HOURS_MASK = 16_777_215;

/** 初期設定ウィザードの画面が読む内容 */
export interface SetupData {
  state: SetupState;
  recording: RecordingSettings;
  encoding: EncodingSettings;
  notify: NotifySettings;
  /** 下書きが指す検出の作業（動いているか、最後のもの） */
  scanTask: SetupTaskView | null;
  /** 保存先のディレクトリ（録画サーバーの中での場所。保存先の登録に使う。画面には出さない） */
  roots: { ring: string; archive: string };
  /**
   * 保存先の、このマシンの上での場所（インストーラーで選んだ場所。画面の表示にのみ使う）。
   * 渡されていなければnull（その行は場所を出さない）
   */
  hostPaths: { ring: string | null; archive: string | null };
  /** インストーラーが検出したチューナーとカードリーダー（最初の値と準備の確認にだけ使う。docs/design/installer.md §18） */
  detected: DetectedDevices;
}

/**
 * 局の表と下書きを合わせた、1局ぶんの値を求める。下書きにない局は全録しない。
 *
 * @param state - 初期設定の状態
 * @param channel - 局の表の値
 * @returns 1局ぶんの下書き
 */
export function draftOf(
  state: SetupState,
  channel: { id: number; keepHoursMask: number; ringStorageId: number | null },
): SetupChannelDraft {
  const draft = state.draft.channels[String(channel.id)];
  if (draft !== undefined) return draft;
  const d = state.draft.defaults;
  return {
    timeshiftEnabled: false,
    ringDays: d.ringDays,
    quality: d.quality,
    retentionDays: d.retentionDays,
    keepHoursMask: channel.keepHoursMask,
    ringStorageId: channel.ringStorageId,
  };
}

/**
 * 配置パターンをマシンの種類と選択から決める：
 * 1一体、2分離（Bは録画サーバー）、3分離（予約はチューナーPC側 = Bを作らない）、4既存Mirakurun共用、
 * 6チューナーPCが複数
 *
 * @param input - マシンの種類、予約・視聴をMiruneが管理するか、既存のMirakurunと共用するか
 * @returns 配置パターンの番号
 */
export function decideDeploymentPattern(input: {
  hostKinds: readonly ('local' | 'mirakc' | 'mirakurun')[];
  manageMirakcB: boolean;
  sharedMirakurun: boolean;
}): number {
  const remote = input.hostKinds.filter((k) => k !== 'local').length;
  if (remote === 0) return 1;
  if (input.sharedMirakurun) return 4;
  if (!input.manageMirakcB) return 3;
  return remote >= 2 ? 6 : 2;
}

/* ---------- チューナー ---------- */

/** チューナーが受信できる放送 */
export type TunerBandId = 'gr' | 'bs_cs' | 'any';
/** チューナーの用途：全録、予約・視聴、使わない */
export type TunerRoleId = 'timeshift' | 'reserve' | 'unused';

/** 受信できる放送ごとの本数 */
export interface BandCounts {
  gr: number;
  bsCs: number;
  any: number;
}

/**
 * 受信できる放送ごとの本数を数える。
 *
 * @param tuners - チューナー
 * @param role - 数える用途。省けばすべて
 * @returns 放送ごとの本数
 */
export function countBands(
  tuners: readonly { band: TunerBandId; role?: TunerRoleId }[],
  role?: TunerRoleId,
): BandCounts {
  const counts: BandCounts = { gr: 0, bsCs: 0, any: 0 };
  for (const t of tuners) {
    if (role !== undefined && t.role !== role) continue;
    if (t.band === 'gr') counts.gr += 1;
    else if (t.band === 'bs_cs') counts.bsCs += 1;
    else counts.any += 1;
  }
  return counts;
}

/**
 * 「全録に使う本数」「予約録画と視聴に使う本数」から、1本ずつの用途を決める（手順2の「使い方を変える」）。
 * 受信できる放送ごとに、並びの先頭から全録用、次に予約・視聴用、残りは使わない。
 * 本数が多すぎるときは、ある分だけ（全録を先に）割り当てる
 *
 * @param tuners - チューナー（並びの順）
 * @param counts - 受信できる放送ごとの、全録に使う本数と予約録画と視聴に使う本数
 * @returns 用途を付けたチューナー
 */
export function assignRolesByCount<T extends { band: TunerBandId }>(
  tuners: readonly T[],
  counts: Record<TunerBandId, { timeshift: number; reserve: number }>,
): (T & { role: TunerRoleId })[] {
  const left = {
    gr: { ...counts.gr },
    bs_cs: { ...counts.bs_cs },
    any: { ...counts.any },
  };
  return tuners.map((t) => {
    const rest = left[t.band];
    if (rest.timeshift > 0) {
      rest.timeshift -= 1;
      return { ...t, role: 'timeshift' as const };
    }
    if (rest.reserve > 0) {
      rest.reserve -= 1;
      return { ...t, role: 'reserve' as const };
    }
    return { ...t, role: 'unused' as const };
  });
}

/**
 * 1本ずつの用途から、受信できる放送ごとの本数に戻す（保存済みのチューナーを画面に出すとき）。
 *
 * @param tuners - 用途を持つチューナー
 * @returns 放送ごとの、全体・全録・予約・視聴の本数
 */
export function roleCountsOf(
  tuners: readonly { band: TunerBandId; role: TunerRoleId }[],
): Record<TunerBandId, { total: number; timeshift: number; reserve: number }> {
  const counts = {
    gr: { total: 0, timeshift: 0, reserve: 0 },
    bs_cs: { total: 0, timeshift: 0, reserve: 0 },
    any: { total: 0, timeshift: 0, reserve: 0 },
  };
  for (const t of tuners) {
    const c = counts[t.band];
    c.total += 1;
    if (t.role === 'timeshift') c.timeshift += 1;
    else if (t.role === 'reserve') c.reserve += 1;
  }
  return counts;
}

/* ---------- 全録する局のおすすめ ---------- */

/** おすすめの局を決める元になるチューナー */
export interface RecommendTuner {
  id: number;
  band: TunerBandId;
  sortOrder: number;
  role: TunerRoleId;
}

/** おすすめの局を決める元になる局 */
export interface RecommendChannel {
  id: number;
  name: string;
  mirakcServiceId: number;
  type: ChannelType;
  transportGroup: string;
  /** 地デジの3桁の番号（「011」）。分からなければnull */
  number: string | null;
  /** サブチャンネルか */
  isSub: boolean;
}

/**
 * リモコンの番号の若い順（番号の分からない局は後ろ。同じなら元の並び）の比較関数。
 *
 * @param a - 比べる局
 * @param b - 比べる局
 * @returns `a`が先なら負、後なら正、同じなら0
 */
function byRemoteNumber(a: RecommendChannel, b: RecommendChannel): number {
  const na = a.number === null ? Number.POSITIVE_INFINITY : Number(a.number);
  const nb = b.number === null ? Number.POSITIVE_INFINITY : Number(b.number);
  return na === nb ? 0 : na - nb;
}

/**
 * 最初から選んでおく局：地デジの主チャンネルを、リモコンの番号の若い順に、
 * 全録用のチューナーで録れる分だけ。BS・CSとサブチャンネルは最初は選ばない。
 * 「録れるか」は設定画面と同じ台数の判定（`planTuners`）で1局ずつ確かめる
 *
 * @param input - チューナー、局、予約・視聴用に残す台数、選んだ局で録れるかの判定（省けば今の用途のままの台数の判定）
 * @returns 最初から選んでおく局の番号
 */
export function recommendChannels(input: {
  tuners: readonly RecommendTuner[];
  channels: readonly RecommendChannel[];
  minReserve: { gr: number; bsCs: number };
  /**
   * 使い方をMiruneが自動で決めるとき、選んだ局で録れるか（用途を決める関数で数える。設定画面と同じ。
   * チューナーを1台残す分も数える）。なければ、今の用途のままの台数の判定
   */
  decide?: (selected: ReadonlySet<number>) => boolean;
}): Set<number> {
  const selected = new Set<number>();
  const tuners = input.tuners.map((t): PlanTuner => ({
    id: t.id,
    band: t.band,
    sortOrder: t.sortOrder,
    role: t.role,
  }));
  const candidates = input.channels.filter((c) => c.type === 'GR' && !c.isSub).sort(byRemoteNumber);
  for (const candidate of candidates) {
    const trial = new Set(selected).add(candidate.id);
    if (input.decide !== undefined) {
      if (input.decide(trial)) selected.add(candidate.id);
      continue;
    }
    const plan = planTuners({
      tuners,
      channels: input.channels.map((c): PlanChannel => ({
        id: c.id,
        name: c.name,
        mirakcServiceId: c.mirakcServiceId,
        type: c.type,
        transportGroup: c.transportGroup,
        timeshiftEnabled: trial.has(c.id),
      })),
      minReserve: input.minReserve,
      pinned: [],
    });
    if (plan.ok) selected.add(candidate.id);
  }
  return selected;
}

/**
 * 局ごとの下書きを、全局まとめての値と選んだ局から作る（初期設定では局ごとの値を聞かない）。
 * 残す時間帯は、「1日中残す」ならすべての時間、選ぶなら局ごとの値（なければすべての時間）
 *
 * @param input - 局、選んだ局、全局まとめての値、残す時間帯の決め方、局ごとの残す時間帯、録画先
 * @returns 局の番号（文字列）をキーにした下書き
 */
export function buildChannelDrafts(input: {
  channels: readonly { id: number; ringStorageId: number | null }[];
  selected: ReadonlySet<number>;
  defaults: SetupDraft['defaults'];
  keepHoursMode: SetupDraft['keepHoursMode'];
  masks: ReadonlyMap<number, number>;
  /** 録画先（自動で登録したもの）。まだなければnull（始めるときに1つだけの録画先が入る） */
  ringStorageId: number | null;
}): Record<string, SetupChannelDraft> {
  return Object.fromEntries(
    input.channels.map((c) => [
      String(c.id),
      {
        timeshiftEnabled: input.selected.has(c.id),
        ringDays: input.defaults.ringDays,
        quality: input.defaults.quality,
        retentionDays: input.defaults.retentionDays,
        keepHoursMask:
          input.keepHoursMode === 'all'
            ? ALL_HOURS_MASK
            : (input.masks.get(c.id) ?? ALL_HOURS_MASK),
        ringStorageId: input.ringStorageId ?? c.ringStorageId,
      },
    ]),
  );
}

/* ---------- 必要な容量と空き ---------- */

/** ディスクの容量と空き */
export interface DiskSpace {
  totalBytes: number;
  freeBytes: number;
}

/** 必要な容量が空きに収まるかの判定の結果 */
export type CapacityLevel =
  /** 収まる */
  | 'ok'
  /** DR（放送画質）は収まるが、変換済みの番組は期間どおりには残らない（古い番組から自動で削除される） */
  | 'converted_tight'
  /** DR（放送画質）が収まらない（進めない） */
  | 'ring_short'
  /** 空きがまだ分からない（保存先の確認中） */
  | 'unknown';

/** 必要な容量の判定 */
export interface CapacityJudgement {
  level: CapacityLevel;
  /** 必要な容量（DR（放送画質）と変換済みの番組の合計） */
  needBytes: number;
  /** 空き（同じディスクなら1つ分、別のディスクなら合計） */
  freeBytes: number;
  /** 録画先と変換済みの保存先が同じディスクとみなせるか */
  sameDisk: boolean;
}

/**
 * 録画先と変換済みの保存先が同じディスクか。ディレクトリの測定（容量と空き）が一致すれば同じとみなす
 * （測るときが少しずれるので、空きは1%か1 GBまでの差を許す）
 *
 * @param ring - 録画先のディスク
 * @param archive - 変換済みの保存先のディスク
 * @returns 同じディスクとみなせるときtrue
 */
export function isSameDisk(ring: DiskSpace, archive: DiskSpace): boolean {
  if (ring.totalBytes !== archive.totalBytes) return false;
  const tolerance = Math.max(1e9, ring.totalBytes * 0.01);
  return Math.abs(ring.freeBytes - archive.freeBytes) <= tolerance;
}

/**
 * 必要な容量が空きに収まるかを判定する（手順「全録する局」の下に出す）。
 *
 * @param input - DR（放送画質）と変換済みの必要な容量、録画先と保存先のディスク（まだ分からなければnull）
 * @returns 判定
 */
export function judgeCapacity(input: {
  ringBytes: number;
  convertedBytes: number;
  ring: DiskSpace | null;
  archive: DiskSpace | null;
}): CapacityJudgement {
  const needBytes = input.ringBytes + input.convertedBytes;
  if (input.ring === null || input.archive === null) {
    return { level: 'unknown', needBytes, freeBytes: 0, sameDisk: false };
  }
  const sameDisk = isSameDisk(input.ring, input.archive);
  const freeBytes = sameDisk
    ? Math.min(input.ring.freeBytes, input.archive.freeBytes)
    : input.ring.freeBytes + input.archive.freeBytes;
  if (input.ringBytes > input.ring.freeBytes) {
    return { level: 'ring_short', needBytes, freeBytes, sameDisk };
  }
  const convertedFree = sameDisk ? input.ring.freeBytes - input.ringBytes : input.archive.freeBytes;
  return {
    level: input.convertedBytes > convertedFree ? 'converted_tight' : 'ok',
    needBytes,
    freeBytes,
    sameDisk,
  };
}

/* ---------- 保存先の自動の登録 ---------- */

/** 保存先の自動の登録の状態 */
export type AutoStorageStatus =
  /** 登録済み */
  | 'ready'
  /** 確認中（録画サーバーに頼んだ） */
  | 'checking'
  /** ディレクトリに書き込めない */
  | 'not_writable'
  /** 確認できなかった（ディレクトリが見つからない、録画サーバーに頼めなかった） */
  | 'failed';

/** 保存先1つの自動の登録の状況 */
export interface AutoStorageItem {
  kind: 'ring' | 'archive';
  status: AutoStorageStatus;
  /** 書き込めない理由（分かったときのみ） */
  reason?: 'permission' | 'read_only';
}

/** 保存先の自動の登録の状況（録画先と保存先） */
export interface AutoStorageView {
  ring: AutoStorageItem;
  archive: AutoStorageItem;
}

/**
 * 両方とも登録済みかを調べる。
 *
 * @param view - 保存先の自動の登録の状況。まだ分からなければnull
 * @returns 両方とも登録済みならtrue
 */
export const autoStorageReady = (view: AutoStorageView | null): boolean =>
  view !== null && view.ring.status === 'ready' && view.archive.status === 'ready';

/**
 * まだ確認中のものがあるか（画面は少し待って読み直す）を調べる。
 *
 * @param view - 保存先の自動の登録の状況。まだ分からなければnull
 * @returns 確認中のものがあるときtrue
 */
export const autoStorageChecking = (view: AutoStorageView | null): boolean =>
  view === null || view.ring.status === 'checking' || view.archive.status === 'checking';

/**
 * 保存先の種類ごとの、登録済みの保存先の空きを求める（初期設定では1つずつしか登録しない）。
 *
 * @param storages - 保存先
 * @param kind - 保存先の種類
 * @returns 容量と空き。登録済みの保存先がなければnull
 */
export function storageSpaceOf(
  storages: readonly {
    kind: 'ring' | 'archive';
    enabled: boolean;
    totalBytes: number;
    usedBytes: number;
  }[],
  kind: 'ring' | 'archive',
): DiskSpace | null {
  const list = storages.filter((s) => s.kind === kind && s.enabled);
  if (list.length === 0) return null;
  return {
    totalBytes: list.reduce((sum, s) => sum + s.totalBytes, 0),
    freeBytes: list.reduce((sum, s) => sum + Math.max(0, s.totalBytes - s.usedBytes), 0),
  };
}

/* ---------- 準備の確認（手順1） ---------- */

/** 準備の確認の項目 */
export type ReadinessId = 'tuner' | 'card' | 'disk' | 'gpu';

/**
 * カードリーダーの確認の見え方（手順1）。checking：確認中、ok：カードが入っていて応答がある、
 * no_reader：リーダーが見えない、no_card：カードが入っていない、no_response：カードが入っているが応答がない、
 * failed：確認できなかった（録画の仕組みが応答しないなど）
 */
export type CardReaderState =
  | 'checking'
  | 'ok'
  | 'no_reader'
  | 'no_card'
  | 'no_response'
  | 'failed'
  // インストーラーの検出の結果（全録の仕組みに頼んだ確認の結果がまだないとき、確認できなかったときの代わり）。
  // カードが入っているかは分からないので、進む前の確認はしない
  | 'detected'
  | 'not_detected';

/**
 * 進むときにカードの確認を促す状態か（カードがないと録画した番組を見られない）を調べる。
 *
 * @param state - カードリーダーの状態
 * @returns 促すときtrue
 */
export const cardReaderBlocksPlayback = (state: CardReaderState | null): boolean =>
  state === 'no_reader' || state === 'no_card' || state === 'no_response';

/**
 * 作業（check-card-reader）の様子から、準備の確認に出すカードリーダーの状態を決める。nullは、行を出さない：
 * - 復号を上流のマシンで行う構成（パターン4）
 * - 全録の仕組みにカードリーダーを渡していない（インストーラーで「つないでいない」と答えた、復号をチューナーのあるマシンで行う構成）
 * - 最初の確認の間で、インストーラーの検出の結果もないとき（出てすぐ消える行を避ける。「もう一度確認」の間は出す）
 * インストーラーが見つけた結果（detected）は、最初の確認の間と、確認できなかったとき（failed）に出す。
 * 見つからなかった結果（not_detected）は、確認できなかったときだけ出す（最初の確認の間は出さない）
 *
 * @param input - 配置パターン、確認の作業、頼むのに失敗したか、確認中の行を出すか、インストーラーの検出の結果
 * @returns カードリーダーの状態。行を出さないときはnull
 */
export function cardReaderState(input: {
  pattern: number | null;
  task: SetupTaskView | null;
  /** 頼んだのに作業の行を作れなかった（通信の失敗など） */
  requestFailed?: boolean;
  showChecking: boolean;
  /** インストーラーが検出したカードリーダー（検出していなければnull） */
  detected?: boolean | null;
  /**
   * 受信に使うチューナーが、すべてチューナーのあるマシンで復号している。録画サーバーのカードリーダーは要らないので、
   * 見つかったとき以外は行を出さない（docs/design/tuner-pc-decode.md §3.5）
   */
  decodedElsewhere?: boolean;
}): CardReaderState | null {
  if (input.pattern === 4) return null;
  if (input.decodedElsewhere === true) {
    const state = cardReaderState({ ...input, decodedElsewhere: false });
    return state === 'ok' || state === 'detected' ? state : null;
  }
  const fromInstaller: CardReaderState | null =
    input.detected === true ? 'detected' : input.detected === false ? 'not_detected' : null;
  if (input.requestFailed === true) return fromInstaller ?? 'failed';
  const { task } = input;
  if (task === null || task.status === 'queued' || task.status === 'running') {
    // 見つからなかった結果（not_detected）は、最初の確認の間は出さない。カードリーダーを渡していない構成では、
    // 確認の結果（configured: false）で行ごと消えるため、出て消える行になる
    return input.showChecking ? 'checking' : fromInstaller === 'detected' ? fromInstaller : null;
  }
  if (task.status === 'failed') return fromInstaller ?? 'failed';
  const result = task.result;
  if (result?.kind !== 'check-card-reader') return fromInstaller ?? 'failed';
  if (!result.configured) return null;
  if (result.readerCount === 0) return 'no_reader';
  if (result.card === 'present') return 'ok';
  if (result.card === 'unresponsive') return 'no_response';
  return result.card === 'absent' ? 'no_card' : 'no_reader';
}

/**
 * 受信に使うチューナーが、すべてチューナーのあるマシンで復号しているか（録画サーバーのカードリーダーが要らない）。
 * カードリーダーの欄と準備の確認で使う（docs/design/tuner-pc-decode.md §3.5）。
 *
 * @param recording 全録の設定のマシンとチューナー
 * @returns すべてマシン側で復号していればtrue
 */
export function decodedElsewhere(recording: {
  hosts: readonly (HostDecodeInput & { id: number })[];
  tuners: readonly DecodePlaceTuner[];
}): boolean {
  const places = decodePlaces(recording.hosts, recording.tuners);
  return !places.server && places.upstreamHostIds.length > 0;
}

/** 準備の確認の1行 */
export interface ReadinessItem {
  id: ReadinessId;
  /** ok：確認できた、ng：見つからない・使えない、wait：確認中 */
  state: 'ok' | 'ng' | 'wait';
  /** カードリーダーの状態（idがcardのとき） */
  card?: CardReaderState;
  /** 右側に出す値に使う数（ディスクの空き、チューナーの本数） */
  freeBytes?: number;
  tunerCount?: number;
  /** ディスクに書き込めない理由 */
  reason?: 'permission' | 'read_only';
}

/**
 * 準備の確認の一覧。サーバーが自分で分かる項目のみを返し、分からない項目は出さない。
 * - チューナー：登録済みのチューナーがあるとき（手順2を済ませて戻ってきたとき）のみ
 * - 録画用のディスク：保存先の自動の登録の結果（確認中は出さない）
 * - GPU：変換するマシンが動作中のときのみ（GPUの有無が分かる）
 * - カードリーダー：全録の仕組みに頼んで確かめた結果（cardReaderState。出さない場合はnull）。カードの番号は読まない
 * 接続されたチューナーの機種は、いまの録画サーバーからは分からないので出さない
 *
 * @param input - チューナーの本数、保存先の自動の登録の状況、録画先の空き、GPU、カードリーダーの確認
 * @returns 準備の確認の行
 */
export function readinessItems(input: {
  tunerCount: number;
  storage: AutoStorageView | null;
  ringFreeBytes: number | null;
  /** 動作中の変換するマシンのGPU。マシンが動作していなければnull */
  gpu: 'found' | 'missing' | null;
  /** カードリーダーの確認。行を出さないときはnull、省けばnull */
  cardReader?: CardReaderState | null;
  /** ディスクの確認の結果が届くまでの間も、行の場所を取っておく（確認中の行を出す）。行が遅れて加わり、配置がずれないように */
  holdDiskRow?: boolean;
}): ReadinessItem[] {
  const items: ReadinessItem[] = [];
  if (input.tunerCount > 0) {
    items.push({ id: 'tuner', state: 'ok', tunerCount: input.tunerCount });
  }
  if (input.cardReader !== undefined && input.cardReader !== null) {
    items.push({
      id: 'card',
      state:
        input.cardReader === 'ok' || input.cardReader === 'detected'
          ? 'ok'
          : input.cardReader === 'checking'
            ? 'wait'
            : 'ng',
      card: input.cardReader,
    });
  }
  if (input.holdDiskRow === true && autoStorageChecking(input.storage)) {
    items.push({ id: 'disk', state: 'wait' });
  } else if (input.storage !== null && !autoStorageChecking(input.storage)) {
    if (autoStorageReady(input.storage) && input.ringFreeBytes !== null) {
      items.push({ id: 'disk', state: 'ok', freeBytes: input.ringFreeBytes });
    } else {
      const failed =
        input.storage.ring.status === 'ready' ? input.storage.archive : input.storage.ring;
      items.push({
        id: 'disk',
        state: 'ng',
        ...(failed.reason === undefined ? {} : { reason: failed.reason }),
      });
    }
  }
  if (input.gpu !== null) items.push({ id: 'gpu', state: input.gpu === 'found' ? 'ok' : 'ng' });
  return items;
}

/* ---------- チャンネルの検出の一覧（見つかった順に足す） ---------- */

/** 「受信できた局」の一覧の1行 */
export interface FoundRow {
  key: string;
  type: ChannelType;
  name: string;
  number: string | null;
}

/**
 * 「受信できた局」の一覧に出す行。検出の途中で進み具合に見つかった局（progress.found）が入っていればそれを
 * 見つかった順に、入っていなければ（今のworker）局の表の主チャンネルを並び順に出す。
 * 検出が終わったあとは局の表を正にする
 *
 * @param input - 検出が動いているか、検出の途中で見つかった局、局の表
 * @returns 一覧の行
 */
export function foundRows(input: {
  running: boolean;
  progressFound: readonly ScanFoundChannel[] | undefined;
  channels: readonly {
    id: number;
    type: ChannelType;
    name: string;
    number: string | null;
    isSub: boolean;
  }[];
}): FoundRow[] {
  if (input.running) {
    return (input.progressFound ?? [])
      .filter((c) => c.isSub !== true)
      .map((c, index) => ({
        key: `p${index}:${c.type}:${c.name}`,
        type: c.type,
        name: c.name,
        number: c.number,
      }));
  }
  return input.channels
    .filter((c) => !c.isSub)
    .map((c) => ({ key: `c${c.id}`, type: c.type, name: c.name, number: c.number }));
}

/**
 * 一覧のうち、いま見せる行の数を1つ進める（届いた行を順に足す動きの1こま）。
 * 届いた数より多く見せていたら（検出し直しで一覧が空になった）届いた数に合わせる
 *
 * @param shown - いま見せている行の数
 * @param total - 届いた行の数
 * @returns 次に見せる行の数
 */
export function nextRevealCount(shown: number, total: number): number {
  if (shown >= total) return total;
  return shown + 1;
}
