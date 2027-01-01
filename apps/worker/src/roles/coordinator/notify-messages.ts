/**
 * 通知の本文の組み立て（副作用なし）。本物の通知（`raiseNotification`を呼ぶ側）と、管理コマンド`notify-test --kind`の
 * 試しの通知が同じ関数を使う。文面を変えるときはここだけを直せば、試しの通知も同じ文面になる。
 * 録画の停止・復帰、マシンの停止・復帰、バックアップの失敗は、それぞれのファイル（health.ts、host-health.ts、backup.ts）にある。
 * 文面は利用者が読むので、内部の用語を出さず、ですます調で書く。
 *
 * @see docs/design/ui-wording.md
 * @module
 */
import {
  LOCAL_MACHINE_LABEL,
  STORAGE_MARKER_LABELS,
  STORAGE_MARKER_STOPPED,
  type SignalCause,
  type StorageMarkerKind,
  displayText,
  formatPerMinute,
  freePercent,
  signalAdvice,
  signalSubject,
} from '@mirune/shared/domain';

/** 1GBのバイト数（10進） */
const GB = 1e9;
/**
 * バイト数を「1.0GB」の形にする。
 *
 * @param bytes バイト数
 * @returns 小数1桁のGB表記
 */
export const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)}GB`;
/**
 * 空き容量の割合を「12.3%」の形にする。
 *
 * @param capacity 空きと全体のバイト数
 * @returns 小数1桁のパーセント表記（容量が分からなければ0.0%）
 */
export const pct = (capacity: { freeBytes: number; totalBytes: number }): string =>
  `${(freePercent(capacity) ?? 0).toFixed(1)}%`;

/** 変換が間に合っていない番組の状態の呼び方（overwrite_riskの本文） */
export const OVERWRITE_STATUS_LABEL: Record<string, string> = {
  queued: '変換待ち',
  extracting: '変換中',
  encoding: '変換中',
  verifying: '変換中',
  failed: '変換に失敗',
};

/** {@link signalErrorsMessage}の入力 */
export interface SignalErrorsInput {
  /** 局の名前 */
  channelName: string;
  /** 対象の日（jstDateLabelの形。「11/10（月）」） */
  dateLabel: string;
  /** その日に基準を超えた番組の数 */
  programs: number;
  /** 原因の見立て。エラーが多ければreception、ドロップが多ければloss */
  cause: SignalCause;
  /** いちばん多かった番組 */
  worst: { programName: string; tei: number; ccErrors: number; perMinute: number };
  /** その局をネットワーク越しに受信しているときの、マシンの呼び名。このマシンのチューナーならnull */
  remote: string | null;
}

/**
 * ドロップとエラーの通知（局ごとに1日1回、翌朝）。何が起きたか → いちばん多かった番組 → 確認する場所の順。
 * エラー（電波の弱さなど）とドロップを書き分け、どちらが多いかで確認する場所を変える。
 * 内部の呼び名（TEI、CCエラー、パケット、ドロップ）は出さない。
 *
 * @param input 局、日、番組の数、原因の見立て、いちばん多かった番組
 * @returns 通知の本文
 */
export function signalErrorsMessage(input: SignalErrorsInput): string {
  const { channelName, dateLabel, programs, cause, worst, remote } = input;
  const parts = [
    ...(worst.tei > 0 ? [`エラー（電波の弱さなど）${worst.tei}`] : []),
    ...(worst.ccErrors > 0 ? [`ドロップ${worst.ccErrors}`] : []),
  ];
  const lead = `${dateLabel}の${displayText(channelName)}で、${signalSubject(cause)}番組が${programs}本ありました。`;
  const detail = `いちばん多かったのは「${displayText(worst.programName)}」で、${parts.join('、')}でした（1分あたり${formatPerMinute(worst.perMinute)}）。`;
  const impact = '再生すると、映像がブロック状に崩れたり、音が途切れたりする場合があります。';
  return `${lead}${detail}${impact}${signalAdvice(cause, remote)}`;
}

/**
 * 保存先の外にあるため削除しなかった映像の知らせ。番組は局と番組名で示す（内部の番号は出さない）。
 *
 * @param input 局の名前、番組名、変換済みの映像かどうか
 * @returns 通知の本文
 */
export function pathRejectedMessage(input: {
  channelName: string;
  programName: string;
  converted: boolean;
}): string {
  return `${displayText(input.channelName)}「${displayText(input.programName)}」の${input.converted ? '変換済みの映像' : '映像'}は、保存先の外にあるため削除しませんでした。保存先の設定を確認してください。`;
}

/**
 * 変換が最終失敗したときのDR（放送画質）の扱い（docs/design/convert-failed-dr.md §7.1）。
 * keeping：これから保存先へ残す、kept：すでに保存先にある、gone：もう上書きされている、null：触れない（対象にしない失敗）
 */
export type ConvertFailedDr = 'keeping' | 'kept' | 'gone' | null;

const CONVERT_FAILED_DR_NOTE: Record<Exclude<ConvertFailedDr, null>, string> = {
  keeping: 'DR（放送画質）を自動で残します。',
  kept: 'DR（放送画質）は残っています。',
  gone: 'DR（放送画質）の録画はすでに上書きされていたため、番組を残すことができませんでした。',
};

/**
 * 変換の最終失敗の通知の本文。
 *
 * @param programName 番組名
 * @param dr DR（放送画質）の扱い。省くと触れない
 * @returns 通知の本文
 */
export function convertFailedMessage(programName: string, dr: ConvertFailedDr = null): string {
  const note = dr === null ? '' : CONVERT_FAILED_DR_NOTE[dr];
  return `「${displayText(programName)}」の変換に失敗しました。${note}`;
}

/**
 * DR（放送画質）を残す前に上書きされたときの通知の本文。
 *
 * @param programName 番組名
 * @returns 通知の本文
 */
export function fallbackCopyMissedMessage(programName: string): string {
  return `「${displayText(programName)}」のDR（放送画質）は、残す前に上書きされました。番組を残すことができませんでした。`;
}

/**
 * DR（放送画質）を残せなかったときの通知の本文。
 *
 * @param programName 番組名
 * @param hours 上書きまでの時間（切り上げ）。分からない、またはすでに過ぎていればnull
 * @returns 通知の本文
 */
export function fallbackCopyFailedMessage(programName: string, hours: number | null): string {
  const when = hours === null ? 'まもなく' : `約${hours}時間後に`;
  return `「${displayText(programName)}」のDR（放送画質）を残すことができませんでした。DR（放送画質）の録画は${when}上書きされます。保存先の空き容量と接続を確認してください。`;
}

/**
 * DR（放送画質）のまま残す番組のコピーが、上書きに間に合わないおそれがあるときの通知の本文（局ごとに束ねる）。
 *
 * @param input 局の名前、上書きまで2時間を切った番組の数、いちばん上書きが近い番組の名前
 * @returns 通知の本文
 */
export function drStoreRiskMessage(input: {
  channelName: string;
  count: number;
  nearestProgramName: string;
}): string {
  return `${displayText(input.channelName)}で、DR（放送画質）を残す処理が遅れています。あと2時間以内に上書きされる番組が${input.count}本あります（いちばん近い番組は「${displayText(input.nearestProgramName)}」）。録画用のディスクの負荷を確認してください。`;
}

/**
 * DR（放送画質）のまま残す番組が、コピーする前に上書きされたときの通知の本文（局ごとに束ねる）。
 *
 * @param channelName 局の名前
 * @param count 上書きされた番組の数
 * @returns 通知の本文
 */
export function drStoreMissedMessage(channelName: string, count: number): string {
  return `${displayText(channelName)}の番組${count}本は、DR（放送画質）を残す前に上書きされました。`;
}

/**
 * DR（放送画質）のまま残す番組のコピーが、規定の回数失敗したときの通知の本文（局ごとに束ねる）。
 *
 * @param channelName 局の名前
 * @param count 失敗した番組の数
 * @returns 通知の本文
 */
export function drStoreFailedMessage(channelName: string, count: number): string {
  return `${displayText(channelName)}の番組${count}本のDR（放送画質）を残すことができませんでした。DR（放送画質）の録画は上書きされると失われます。保存先の空き容量と接続を確認してください。上書きされる前であれば、設定の「処理の状況」から再実行できます。`;
}

/**
 * 全録の書き込みが遅れて、DR（放送画質）を残すコピーを止めているときの通知の本文。
 *
 * @param channelNames 書き込みが遅れている局の名前
 * @returns 通知の本文
 */
export function recordingLagMessage(channelNames: readonly string[]): string {
  const where = channelNames.length === 0 ? '' : `（${channelNames.map(displayText).join('、')}）`;
  return `全録の書き込みが遅れているため${where}、DR（放送画質）を残す処理を一時停止しました。録画用のディスクの負荷を確認してください。`;
}

/**
 * 変換が間に合っていない番組のDR（放送画質）が上書きされそうなときの通知の本文。
 *
 * @param input 局の名前、番組名、上書きまでの分数、変換の状態
 * @returns 通知の本文
 */
export function overwriteRiskMessage(input: {
  channelName: string;
  programName: string;
  minutes: number;
  status: string;
}): string {
  return `${displayText(input.channelName)}「${displayText(input.programName)}」のDR（放送画質）の録画が、約${input.minutes}分後に上書きされます。変換は完了していません（${OVERWRITE_STATUS_LABEL[input.status] ?? input.status}）。`;
}

/**
 * 変換済みの番組の保存先の空きが、しきい値を下回ったときの通知の本文。
 *
 * @param input 空き容量、しきい値、自動削除の有効・無効、今回の削除の予定
 * @returns 通知の本文
 */
export function lowSpaceMessage(input: {
  /** 保存先の空きと全体のバイト数 */
  capacity: { freeBytes: number; totalBytes: number };
  /** 自動削除を始める空き容量のしきい値（パーセント） */
  thresholdPercent: number;
  /** 自動削除が有効か */
  enabled: boolean;
  /** 今回の削除の予定（本数と合計の容量） */
  plannedCount: number;
  /** 今回の削除の予定の合計の容量（バイト） */
  plannedBytes: number;
}): string {
  const head = `変換済みの番組の保存先の空き容量が${pct(input.capacity)}（${gb(input.capacity.freeBytes)}）になり、しきい値の${input.thresholdPercent}% を下回りました。`;
  return input.enabled
    ? `${head}残していない番組を古い順に削除して、空き容量を確保します（今回${input.plannedCount}本、約${gb(input.plannedBytes)}）。`
    : `${head}自動削除が無効のため、削除は行いません。`;
}

/**
 * 自動削除をしても空きがしきい値まで回復しなかったときの通知の本文。
 *
 * @param input 削除した本数、空き容量、しきい値、削除できなかった本数
 * @returns 通知の本文
 */
export function lowSpaceShortfallMessage(input: {
  /** 削除した番組の数 */
  deleted: number;
  /** 保存先の空きと全体のバイト数 */
  capacity: { freeBytes: number; totalBytes: number };
  /** 自動削除を始める空き容量のしきい値（パーセント） */
  thresholdPercent: number;
  /** 削除できなかった番組の数 */
  notDeleted: number;
}): string {
  return `古い番組を${input.deleted}本削除しても、空き容量は${pct(input.capacity)}（${gb(input.capacity.freeBytes)}）のままで、しきい値の${input.thresholdPercent} %まで回復しません。残している番組が多いか、削除できなかった番組があります（削除できなかった番組${input.notDeleted}本）。保存先を増やすか、残している番組を減らしてください。`;
}

/**
 * 全録の録画先の空きが、リングがこれから使う分より少ない（health。ring-space.ts）。
 * リングは1周するまで少しずつ領域を使うので、今は録画できていても、途中で空きが尽きて止まる。
 *
 * @param disks ディスクごとの、全録の録画先の名前、空き容量、これから使う容量（バイト）
 * @returns 通知の本文
 */
export function ringSpaceShortMessage(
  disks: { names: string[]; freeBytes: number; pendingBytes: number }[],
): string {
  const lines = disks.map(
    (disk) =>
      `全録の録画先（${disk.names.join('、')}）の空き容量は${gb(disk.freeBytes)}ですが、全録の録画は、DR（放送画質）の上書きが始まるまでに、さらに${gb(disk.pendingBytes)}を使用します。`,
  );
  return `${lines.join('')}このままでは空き容量がなくなった時点で、そのディスクの全局の録画が止まります。同じディスクにある変換済みの番組や不要なファイルを削除するか、全録の録画先を空き容量の多いディスクに変更してください。`;
}

/**
 * 暗号を解けていない録画（復号に失敗したまま録られた録画）が見つかった。何度変換しても同じなので、原因の確認を促す。
 * チューナーのあるマシンで復号している局は、録画サーバーではなく、そのマシンのカードリーダーとカードを案内する
 * （docs/design/tuner-pc-decode.md §3.5）。
 *
 * @param places 復号する場所。`server`は録画サーバーのカードで復号するチューナーがあるか、`upstream`はマシン側で復号するマシンの名前。省略すると録画サーバーのみ
 * @returns 通知の本文
 */
export function undecodedRecordingMessage(
  places: { server: boolean; upstream: readonly string[] } = { server: true, upstream: [] },
): string {
  const head = '録画の暗号を解除できていません。';
  if (places.upstream.length === 0) return `${head}カードリーダーとカードを確認してください。`;
  const names = places.upstream.map((name) => `「${name}」`).join('、');
  return places.server
    ? `${head}${LOCAL_MACHINE_LABEL}と${names}のカードリーダーとカードを確認してください。`
    : `${head}${names}のカードリーダーとカードを確認してください。`;
}

/**
 * 録画先・保存先が見つからない（ディスクの接続が外れたなど）。
 *
 * @param labels 見つからない場所の種類の呼び名（「全録の録画先」など）
 * @returns 通知の本文
 */
export function storageMissingMessage(labels: string[]): string {
  return `${labels.join('、')}が見つかりません。録画や変換済みの番組を保存できないおそれがあります。ディスクが接続されているか確認してください。`;
}

/**
 * 録画先・保存先が見つかるようになったときの通知の本文。
 *
 * @param labels 見つかるようになった場所の種類の呼び名
 * @returns 通知の本文
 */
export function storageRecoveredMessage(labels: string[]): string {
  return `${labels.join('、')}が見つかるようになりました。`;
}

/**
 * 録画用のディスクが見つからない（保存先のマーカーのファイルがない。docs/design/installer.md §17.3）。止めているものを添える。
 *
 * @param kinds 見つからない保存先の種類
 * @returns 通知の本文
 */
export function storageMarkerMissingMessage(kinds: StorageMarkerKind[]): string {
  const labels = kinds.map((kind) => STORAGE_MARKER_LABELS[kind]).join('、');
  const stopped = kinds.map((kind) => STORAGE_MARKER_STOPPED[kind]).join('。');
  return `録画用のディスクが見つかりません（${labels}）。${stopped}。ディスクの接続とマウントを確認してください。`;
}

/**
 * 録画用のディスクが戻ったときの通知の本文。
 *
 * @param kinds 戻った保存先の種類
 * @returns 通知の本文
 */
export function storageMarkerRecoveredMessage(kinds: StorageMarkerKind[]): string {
  return `録画用のディスクが戻りました（${kinds.map((kind) => STORAGE_MARKER_LABELS[kind]).join('、')}）。`;
}

/**
 * チューナーの全録が繰り返し止まるときの通知の本文。
 *
 * @param label 止まっている全録の局の名前（局が分からなければrecorderの名前）
 * @param remote ネットワーク越しに受信しているときのマシンの呼び名。このマシンならnull
 * @returns 通知の本文
 */
export function tunerFaultMessage(label: string, remote: string | null): string {
  return remote === null
    ? `${label}の全録が繰り返し止まっています。チューナーまたはB-CASカードに異常があるおそれがあります。`
    : `${label}の全録が繰り返し止まっています。「${remote}」との接続、またはそのマシンのチューナーに異常があるおそれがあります。`;
}

/**
 * CMスキップの透かしロゴが合わなくなった疑い（docs/design/cm-detection.md §4.10の7）。局ごとに1回。
 *
 * @param channelName 局の名前
 * @returns 通知の本文
 */
export function cmLogoMismatchMessage(channelName: string): string {
  return `${displayText(channelName)}の透かしロゴが、登録したロゴと一致していない可能性があります。CM解析をした番組で、ロゴが映っていた割合が続けて低くなっています。局がロゴを変更した場合は、設定の「CMスキップ」でロゴを作成し直してください。`;
}

/**
 * GPUを使えない状態が続いている。workerが立て直し（再起動）を繰り返しても戻らなかったときに出す。
 * 何が起きたか → 影響 → 確認してほしいこと の順。内部の呼び名（NVML、CUDA、コンテナ）は出さない。
 *
 * @param input 対象のマシンの呼び方（workerLabel）、窓の中の立て直しの回数、その窓の長さ（分）
 * @returns 通知の本文
 */
export function gpuLostMessage(input: {
  label: string;
  restarts: number;
  windowMinutes: number;
}): string {
  const span =
    input.windowMinutes % 60 === 0 ? `${input.windowMinutes / 60}時間` : `${input.windowMinutes}分`;
  return `${input.label}でGPUを使用できなくなりました。${span}の間に自動で${input.restarts}回再起動しましたが、回復しませんでした。番組の変換と、再生用の映像の変換が停止しています。変換待ちの番組は、GPUを使用できるようになると自動で再開します。そのマシンを再起動するか、GPUのドライバーの状態を確認してください。`;
}

/**
 * 変換のエンコーダーを使えない（docs/design/encoders.md §5.2）。変換の「自動」でGPUが見つからないとき（ソフトウェアには
 * 黙って切り替えない）と、設定したエンコーダーがそのマシンで使えないときに出す。変換待ちの番組は消えず、使えるようになると再開する。
 * 何が起きたか → 影響 → 確認してほしいこと の順。
 *
 * @param input マシンの呼び方（workerLabel）と、使えない理由
 * @returns 通知の本文
 */
export function encoderUnavailableMessage(input: {
  label: string;
  reason: 'no-hardware' | 'unavailable';
}): string {
  const cause =
    input.reason === 'no-hardware'
      ? '変換に使用できるGPUが見つかりません'
      : '設定したエンコーダーを使用できません';
  return `${input.label}で${cause}。変換を開始できず、変換待ちの番組が増えています。GPUが認識されているかを確認するか、設定の「変換」でエンコーダーを選択し直してください。ソフトウェアを選択すると変換できますが、時間がかかります。`;
}

/**
 * ソフトウェアへの切り替えが続けて起きた（ハードウェアが壊れているのに、遅い変換が黙って続くのを防ぐ。
 * docs/design/encoders.md §5.3）。
 *
 * @param input ソフトウェアで変換した直近の番組の件数
 * @returns 通知の本文
 */
export function softwareFallbackMessage(input: { count: number }): string {
  return `変換がハードウェアで続けて失敗したため、直近${input.count}件の番組をソフトウェアで変換しました。ソフトウェアでの変換は時間がかかり、1日分の処理を完了できなくなるおそれがあります。GPUとドライバーの状態を確認してください。`;
}

/**
 * シリーズの決まりが変わって、番組のシリーズを自動で整理した（docs/design/search.md §2.4.1）。
 * 「毎回残す」「毎回予約」は、今まで対象だった番組が外れない。
 *
 * @param moved シリーズを付け替えた番組の数
 * @returns 通知の本文
 */
export function seriesRegroupedMessage(moved: number): string {
  return `同じ番組の回を1つのシリーズに集約しました（シリーズを変更した番組は${moved}件です）。「毎回残す」「毎回予約」の対象の番組は変わりません。`;
}

/**
 * 録画のバックアップ先が見つからない状態が続いたときの通知の本文（docs/design/export.md §8.3）。
 *
 * @param input バックアップ先の名前、続いた時間（設定の時間）、コピーを待っている番組の数
 * @returns 通知の本文
 */
export function exportTargetMissingMessage(input: {
  targetName: string;
  hours: number;
  waiting: number;
}): string {
  const waiting = input.waiting > 0 ? `（待ち${input.waiting}本）` : '';
  return `バックアップ先「${displayText(input.targetName)}」が${input.hours}時間以上見つかりません。録画をコピーできていません${waiting}。NASの電源、接続、マウントを確認してください。`;
}

/**
 * 見つからないと通知した録画のバックアップ先が、再び見つかったときの通知の本文。
 *
 * @param input バックアップ先の名前、コピーを待っている番組の数
 * @returns 通知の本文
 */
export function exportTargetRecoveredMessage(input: {
  targetName: string;
  waiting: number;
}): string {
  const waiting = input.waiting > 0 ? `（${input.waiting}本）` : '';
  return `バックアップ先「${displayText(input.targetName)}」を再び認識しました。コピー待ちの番組${waiting}のコピーを再開します。`;
}

/**
 * 録画のバックアップ先の空きが足りなくなったときの通知の本文。
 *
 * @param input バックアップ先の名前と空き容量（バイト。測れていなければnull）
 * @returns 通知の本文
 */
export function exportTargetFullMessage(input: {
  targetName: string;
  freeBytes: number | null;
}): string {
  const free = input.freeBytes === null ? '' : `（空き${gb(input.freeBytes)}）`;
  return `バックアップ先「${displayText(input.targetName)}」の空き容量が不足しています${free}。録画のコピーを停止しています。バックアップ先の空き容量を確保してください。空き容量を確保すると、自動で再開します。Miruneはバックアップ先のファイルを削除しません。`;
}

/**
 * 定期の確認で、バックアップ済みのファイルが見つからなかったときの通知の本文。
 * 多数が見つからないとき（フォルダーの取り違えの疑い）は、コピーし直さずに確認を促す。
 *
 * @param input バックアップ先の名前、見つからなかった数、コピーし直す数、元もなくコピーし直せない数、取り違えの疑い
 * @returns 通知の本文
 */
export function exportFilesLostMessage(input: {
  targetName: string;
  missing: number;
  recopy: number;
  lost: number;
  suspect: boolean;
}): string {
  const head = `バックアップ先「${displayText(input.targetName)}」で、バックアップ済みのファイルが${input.missing}本見つかりませんでした。`;
  if (input.suspect) {
    return `${head}多くのファイルが見つからないため、コピーし直していません。マウントしているフォルダーが正しいか確認してください。`;
  }
  const recopy = input.recopy > 0 ? `${input.recopy}本は、Miruneからコピーし直します。` : '';
  const lost =
    input.lost > 0
      ? `${input.lost}本は、Miruneにも残っていないため、コピーし直すことができません。`
      : '';
  return `${head}${recopy}${lost}バックアップ先でファイルを削除・移動していないか確認してください。`;
}

/**
 * 録画のバックアップ（コピー）が再試行のあとも失敗したときの通知の本文（バックアップ先ごとに1日1回）。
 *
 * @param input バックアップ先の名前、失敗している番組の数、いちばん新しい番組の名前
 * @returns 通知の本文
 */
export function exportFailedMessage(input: {
  targetName: string;
  count: number;
  newestProgramName: string;
}): string {
  return `バックアップ先「${displayText(input.targetName)}」への録画のコピーに、${input.count}本失敗しました（いちばん新しい番組は「${displayText(input.newestProgramName)}」）。1日後に自動で再実行します。続く場合は、設定の「処理の状況」を確認してください。`;
}
