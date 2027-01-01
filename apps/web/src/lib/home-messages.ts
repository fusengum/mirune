/**
 * ホームの画面の文言と、全録の状態の要約の決め方。副作用はない。
 *
 * 要約は「全録の状態」の画面（lib/status.ts）が集めた値から作り、異常があれば目立つバナーにして入口にする。
 *
 * @see docs/design/home.md §3
 * @module
 */

import { NOTICE_LINK_LABEL, newVersionText, updateOutcomeText } from './release-messages';
import {
  type SignalDaySummary,
  type StorageMarkerMissing,
  storageMarkerMissingText,
} from '@mirune/shared/domain';
import { type ChannelType, firstAlertType, statusHref } from './channel-type-tabs';
import { formatBytes, freePercentOf } from './format';
import { RECOMMEND_HOME_NOTE, RECOMMEND_HREF } from './recommend-messages';
import { signalAlertText } from './signal-status-messages';

/** 大きなメニュー。並びは上のメニューと同じ */
export const HOME_MENU = [
  { id: 'guide', label: '番組表', note: '日付とチャンネルで選択する', href: '/guide' },
  { id: 'programs', label: '録画一覧', note: '予約で録画した番組と残した番組', href: '/programs' },
  { id: 'search', label: '検索', note: '番組名や出演者から検索', href: '/search' },
  {
    id: 'recommend',
    label: 'おすすめ',
    note: RECOMMEND_HOME_NOTE,
    href: RECOMMEND_HREF,
    // 星（上のメニューにはない項目なので、絵はここに置く）
    iconPath: 'M12 2l3 7h7l-5.5 4.5 2 7.5L12 16.5 5.5 21l2-7.5L2 9h7z',
  },
  { id: 'settings', label: '設定', note: '全録の状態と各種の設定', href: '/settings' },
] as const;

/** 入口の見出し（体言止め） */
export const CONTINUE_TITLE = '続きから視聴';
export const RECENT_TITLE = '新しく録画された番組';
/** よく視聴するシリーズ（おすすめの画面と同じ選び方）。押すと回の一覧が開く */
export const FREQUENT_SERIES_TITLE = 'よく視聴するシリーズ';
/** イマーシブのホームで、ジャンル別の行をまとめる区画 */
export const GENRE_SECTION_TITLE = 'ジャンルから選択する';
export const GENRE_SECTION_NOTE = '録画のある番組から';
/** 個人設定の、ジャンルから選択するに出すジャンルのカード */
export const HOME_GENRES_TITLE = 'ホームのジャンル';
export const HOME_GENRES_NOTE =
  'イマーシブの表示のホームで、「ジャンルから選択する」に表示するジャンルと順を選択します。';
export const HOME_GENRES_AUTO_LABEL = '自動（録画の多い順）';
export const HOME_GENRES_AUTO_NOTE = '最近の録画で3本以上あるジャンルを、多い順に表示します。';
export const HOME_GENRES_MANUAL_LABEL = '自分で選択する';
export const HOME_GENRES_MANUAL_NOTE =
  'チェックしたジャンルを、この順に表示します。録画がないジャンルは表示しません。';
export const HOME_GENRES_UP_LABEL = '上へ移動';
export const HOME_GENRES_DOWN_LABEL = '下へ移動';
export const HOME_GENRES_EMPTY = 'ジャンルを1つ以上選択してください。';
export const HOME_GENRES_SAVE_LABEL = '保存する';
export const HOME_GENRES_SAVED = 'ホームのジャンルを保存しました。';
/**
 * 並べ替えのボタンの読み上げを作る
 *
 * @param name ジャンルの名前
 * @param direction 上へ・下へのボタンの文言
 * @returns 読み上げの文
 */
export const homeGenreMoveLabel = (name: string, direction: string): string =>
  `${name}を${direction}`;
/**
 * ジャンル別の行の番組数の表示を作る。
 *
 * @param n 番組の数
 * @returns `12番組`の形の文
 */
export const genreCountText = (n: number): string => `${n}番組`;
/** イマーシブの看板の切り替えの操作（読み上げとツールチップ） */
export const HERO_PAUSE_LABEL = '自動の切り替えを停止';
export const HERO_RESUME_LABEL = '自動の切り替えを再開';
/**
 * イマーシブの看板の切り替えの点の読み上げを作る。
 *
 * @param index 表示するおすすめの番号（1から）
 * @param count おすすめの総数
 * @returns 読み上げの文
 */
export const heroDotLabel = (index: number, count: number): string =>
  `${count}本中${index}本目のおすすめを表示`;
/** 通常の表示のホームに並べるシリーズの数（残りはおすすめの画面の「すべてを表示」） */
export const HOME_FREQUENT_ROWS = 5;
/** 「新しく録画された番組」の右のリンク。全録の番組は録画一覧に並ばないので、番組表へ */
export const RECENT_MORE_LABEL = '番組表で表示';

/** 入口に出す番組の数 */
export const HOME_LIST_LIMIT = 8;

export const RECENT_EMPTY =
  '再生できる番組はまだありません。録画が終わって変換が完了すると、ここに新しい順に表示されます。';

/** 要約に必要な、全録の状態の値（lib/status.ts のRecordingStatusから取る） */
export interface HomeStatusInput {
  channels: {
    name: string;
    /** 放送の種類。あれば、異常のある種類を全録の状態の行き先に付ける */
    type?: ChannelType;
    timeshiftEnabled: boolean;
    recording: boolean;
    /** 今日、エラーやドロップが多い番組のまとめ（status.tsのsignalToday）。なければnull */
    signalToday: SignalDaySummary | null;
    convertQueued: number;
    convertActive: number;
    convertFailed: number;
    /** DR（放送画質）のまま残す番組の、残す処理中・待ち・失敗の数（status.ts）。省けば0 */
    storeCopying?: number;
    storePending?: number;
    storeFailed?: number;
  }[];
  /** 番組の残し方。省けば変換して残す（docs/design/dr-store.md §16.3） */
  storeMode?: 'convert' | 'dr';
  /** 変換済みの保存先（archive）の合計 */
  archive: { totalBytes: number; usedBytes: number }[];
  /** チューナーのあるマシン（画面での呼び方と状態） */
  hosts: { label: string; status: 'online' | 'offline' | 'unknown' }[];
  /** 録画用のディスクが見つからない保存先（status.tsのstorageMarkerMissing）。なければ空か省く */
  storageMarkerMissing?: StorageMarkerMissing[];
  /** 新しいバージョン（`X.Y.Z`）。なければnullか省く */
  newVersion?: string | null;
  /** 画面からの更新か元のバージョンへの復元が、待ちか実行中か。省けばfalse */
  updating?: boolean;
  /** 最後に終わった更新か復元の結果（update-requests.tsの`loadLastUpdateOutcome`）。なければnullか省く */
  updateOutcome?: {
    taskId: number;
    kind: 'update-apply' | 'update-rollback';
    outcome: 'done' | 'warning' | 'failed';
    version: string | null;
    warningCount: number;
    autoRolledBackTo: string | null;
  } | null;
}

/**
 * 管理者にのみ出す知らせ（新しいバージョン、終わった更新か復元の結果）。全録の異常（`alerts`）とは別に持つ。
 * 赤とベルの赤い丸は、更新か復元の失敗（`tone: 'danger'`）のときのみ（docs/design/release-update.md §5.4・§7.6）
 */
export interface HomeNotice {
  /** 「確認しました」の鍵（`release:<バージョン>`、`update:<作業の番号>`） */
  key: string;
  /** info：中立の色、danger：失敗（赤） */
  tone: 'info' | 'danger';
  text: string;
  href: string;
  linkLabel: string;
}

/** 全録の状態の要約の色（異常なし、注意、異常）。 */
export type HomeStatusTone = 'ok' | 'warn' | 'danger';

/** 全録の状態の要約。ホームのバナーと全録の状態のアイコンに使用する。 */
export interface HomeStatus {
  tone: HomeStatusTone;
  /** 「全録8チャンネルを録画中」のような短い項目。異常がなくても出す */
  items: { label: string; value: string }[];
  /** 異常の説明（ですます調の文）。重いものから順。なければ空 */
  alerts: string[];
  /** `alerts`と同じ並びの、各異常の「同じ知らせか」を決めるキーと、確認して消せるか（docs/design/home.md §3.1） */
  alertInfo: { key: string; dismissible: boolean; tone: Exclude<HomeStatusTone, 'ok'> }[];
  /** 全録する局が1つもない（初期設定の直後など）。バナーの代わりに案内を出す。録画用のディスクが見つからないときはバナーを出す */
  noChannels: boolean;
  /** 異常ではない知らせ。`tone`には影響しない */
  notices: HomeNotice[];
  /**
   * 更新中か。`notices`と違い、すべてのユーザーに出し、「確認しました」で消せない（終われば消える）。
   * `tone`とベルの赤い丸には影響しない（docs/design/release-update.md §7.3）
   */
  updating: boolean;
  /** バナーから行く全録の状態の行き先。異常のある種類があればその種類を選んで開く（/status?type=BS） */
  href: string;
}

/** バナーから行く先の文言 */
export const STATUS_LINK_LABEL = '全録の状態';
export const STATUS_LINK_LABEL_ALERT = '全録の状態を確認';
/** 上のバーのアイコン */
export const STATUS_BELL_LABEL = '全録の状態';
export const STATUS_BELL_LABEL_ALERT = '全録の状態（確認が必要な項目があります）';
export const STATUS_POPOVER_LABEL = '全録の状態の要約';
/** バナーの「確認しました」（押すと、その内容のバナーが消える。docs/design/home.md §3.1） */
export const STATUS_DISMISS_LABEL = '確認しました';
export const STATUS_DISMISS_ARIA = '全録の状態の知らせを確認しました';
export const STATUS_DISMISS_FAILED = '確認を記録できませんでした。もう一度お試しください。';
export const NO_CHANNELS_TEXT =
  '全録する局がまだありません。「全録の設定」で全録する局を選択してください。';

const FREE_WARN_PERCENT = 10;

/**
 * 受信状態の知らせ（ドロップ・エラー）のキーを作る。局、原因（エラーかドロップか）、該当の番組の集合で決まる。
 * 番組は日ごとに別なので、日付が変われば別のキーになる。件数の増減だけでは変わらず、別の番組が加わると変わる。
 *
 * @param channelName 局名
 * @param today 今日の原因（`cause`）と該当の番組のID（`programIds`）
 * @returns 知らせのキー
 */
export function signalAlertKey(
  channelName: string,
  today: Pick<SignalDaySummary, 'cause' | 'programIds'>,
): string {
  return `signal:${channelName}:${today.cause}:${today.programIds.join(',')}`;
}

/**
 * バナーの「確認しました」で消すキーを取り出す。消せない異常が1つでもあれば空（バナーごと消せない）。異常がなくても空にする。
 *
 * @param status 全録の状態の要約（`alertInfo`を使用する）
 * @returns 消すキーの配列
 */
export function dismissibleKeys(status: Pick<HomeStatus, 'alertInfo'>): string[] {
  const { alertInfo } = status;
  return alertInfo.length > 0 && alertInfo.every((a) => a.dismissible)
    ? alertInfo.map((a) => a.key)
    : [];
}

/**
 * 今ある異常のうち、消せるもののキーを取り出す。確認済みの記録から、もう起きていない異常を取り除くのに使用する。
 *
 * @param status 全録の状態の要約（`alertInfo`を使用する）
 * @returns 消せる異常のキーの配列
 */
export function activeDismissibleKeys(status: Pick<HomeStatus, 'alertInfo'>): string[] {
  return status.alertInfo.filter((a) => a.dismissible).map((a) => a.key);
}

/**
 * 確認済みのキーに当たる、消せる異常を取り除く。残りの異常から色と行き先を決め直す。全録の状態の画面には使用しない。
 *
 * @param status 全録の状態の要約
 * @param dismissed 確認済みのキー
 * @returns 異常を取り除いた要約。取り除くものがなければ引数のまま
 */
export function applyDismissals(status: HomeStatus, dismissed: readonly string[]): HomeStatus {
  const notices = status.notices.filter((n) => !dismissed.includes(n.key));
  if (notices.length !== status.notices.length) {
    status = { ...status, notices };
  }
  const keep = status.alertInfo.flatMap((a, i) =>
    a.dismissible && dismissed.includes(a.key) ? [] : [i],
  );
  if (keep.length === status.alertInfo.length) return status;
  const alertInfo = keep.flatMap((i) => status.alertInfo[i] ?? []);
  const alerts = keep.flatMap((i) => status.alerts[i] ?? []);
  const tone: HomeStatusTone =
    alertInfo.length === 0 ? 'ok' : alertInfo.some((a) => a.tone === 'danger') ? 'danger' : 'warn';
  return {
    ...status,
    alerts,
    alertInfo,
    tone,
    ...(alerts.length === 0 ? { href: statusHref(null) } : {}),
  };
}

/**
 * 全録の状態の値から、ホームに出す要約を作る。
 *
 * @param input 全録の状態の値（局、保存先、チューナーのあるマシン）
 * @returns 全録の状態の要約
 */
export function summarizeHomeStatus(input: HomeStatusInput): HomeStatus {
  const enabled = input.channels.filter((c) => c.timeshiftEnabled);
  const recording = enabled.filter((c) => c.recording);
  const stopped = enabled.filter((c) => !c.recording);
  const disturbed = enabled.flatMap((c) =>
    c.signalToday === null ? [] : [{ ...c, today: c.signalToday }],
  );
  const dr = input.storeMode === 'dr';
  // DR（放送画質）のまま残す間は、変換待ちの代わりにDRを残す処理の待ちを数える（切り替えの前の変換の失敗は数え続ける）
  const queued = enabled.reduce(
    (acc, c) =>
      acc +
      (dr ? (c.storePending ?? 0) + (c.storeCopying ?? 0) : c.convertQueued + c.convertActive),
    0,
  );
  const failed = enabled.reduce((acc, c) => acc + c.convertFailed, 0);
  const storeFailed = dr ? enabled.reduce((acc, c) => acc + (c.storeFailed ?? 0), 0) : 0;
  const offline = input.hosts.filter((h) => h.status === 'offline');
  const total = input.archive.reduce((acc, s) => acc + s.totalBytes, 0);
  const used = input.archive.reduce((acc, s) => acc + s.usedBytes, 0);
  const freePercent = freePercentOf(total, used);

  const alerts: string[] = [];
  const alertInfo: HomeStatus['alertInfo'] = [];
  let tone: HomeStatusTone = 'ok';
  // キーと消せるかは、文と同じ場所で決める。全録が止まる・録画用のディスクがない・チューナーに届かない異常は、見逃すと録画が欠けるので消せない
  const note = (
    text: string,
    key: string,
    dismissible: boolean,
    level: 'warn' | 'danger',
  ): void => {
    alerts.push(text);
    alertInfo.push({ key, dismissible, tone: level });
  };
  // 録画用のディスクが見つからない間は、いちばん重い異常として先頭に出す（しきい値を待たない）
  const missingStorage = input.storageMarkerMissing ?? [];
  if (missingStorage.length > 0) {
    tone = 'danger';
    note(
      storageMarkerMissingText(missingStorage.map((m) => m.kind)),
      'storage-missing',
      false,
      'danger',
    );
  }
  if (stopped.length > 0) {
    tone = 'danger';
    note(
      `${stopped.map((c) => c.name).join('、')}の録画が止まっています。`,
      'recording-stopped',
      false,
      'danger',
    );
  }
  if (offline.length > 0) {
    tone = 'danger';
    note(
      `${offline.map((h) => h.label).join('、')}に接続できません。`,
      'host-offline',
      false,
      'danger',
    );
  }
  if (freePercent !== null && freePercent < FREE_WARN_PERCENT) {
    if (tone === 'ok') tone = 'warn';
    // 5 %ずつの区切りでキーを変える（さらに減ったら出し直す。少しの増減では出し直さない）
    note(
      `${dr ? '残す番組の保存先' : '変換済みの保存先'}の空き容量が残り${Math.round(freePercent)} %です。`,
      `free-space:${Math.floor(freePercent / 5) * 5}`,
      true,
      'warn',
    );
  }
  if (failed > 0) {
    if (tone === 'ok') tone = 'warn';
    note(`変換に失敗した番組が${failed}本あります。`, `convert-failed:${failed}`, true, 'warn');
  }
  if (storeFailed > 0) {
    if (tone === 'ok') tone = 'warn';
    note(
      `DR（放送画質）を残す処理に失敗した番組が${storeFailed}本あります。`,
      `store-failed:${storeFailed}`,
      true,
      'warn',
    );
  }
  // エラーやドロップが多い番組がある局（通知と同じ基準）。局ごとに1行
  for (const c of disturbed) {
    if (tone === 'ok') tone = 'warn';
    note(signalAlertText(c.name, c.today), signalAlertKey(c.name, c.today), true, 'warn');
  }

  const items: HomeStatus['items'] = [
    {
      label: '全録',
      value:
        enabled.length === 0
          ? 'なし'
          : stopped.length === 0
            ? `${enabled.length}チャンネルを録画中`
            : `${recording.length} / ${enabled.length}チャンネルを録画中`,
    },
    {
      label: '空き容量',
      value:
        input.archive.length === 0 || total === 0
          ? '未測定'
          : `${formatBytes(total - used)}（${Math.round(freePercent ?? 0)} %）`,
    },
    {
      label: dr ? 'DR（放送画質）を残す処理の待ち' : '変換待ち',
      value: queued === 0 ? 'なし' : `${queued}本`,
    },
  ];

  const alertType = firstAlertType(
    input.channels.flatMap((c) =>
      c.type === undefined
        ? []
        : [
            {
              type: c.type,
              timeshiftEnabled: c.timeshiftEnabled,
              recording: c.recording,
              signalToday: c.signalToday,
            },
          ],
    ),
  );

  return {
    tone,
    items,
    alerts,
    alertInfo,
    noChannels: enabled.length === 0 && missingStorage.length === 0,
    notices: [
      ...(input.updateOutcome === undefined || input.updateOutcome === null
        ? []
        : [
            {
              key: `update:${String(input.updateOutcome.taskId)}`,
              tone:
                input.updateOutcome.outcome === 'failed' ? ('danger' as const) : ('info' as const),
              text: updateOutcomeText(input.updateOutcome),
              href: '/settings/update',
              linkLabel: NOTICE_LINK_LABEL,
            },
          ]),
      ...(input.newVersion === undefined || input.newVersion === null
        ? []
        : [
            {
              key: `release:${input.newVersion}`,
              tone: 'info' as const,
              text: newVersionText(input.newVersion),
              href: '/settings/update',
              linkLabel: NOTICE_LINK_LABEL,
            },
          ]),
    ],
    updating: input.updating ?? false,
    href: statusHref(alertType),
  };
}
