/**
 * 設定「テロップの読み取り」の画面の文言。
 *
 * 画面の言葉は`docs/design/ui-wording.md`に従う（OCR、モデル、ジョブなどの内部の言葉は出さない）。副作用なし。
 * 数や長さの書き方（件、時間、分）は文字起こし（transcript-messages.ts）と同じものを使う。単体テストはtelop-messages.test.ts。
 *
 * @see docs/design/transcript-search.md §8.6
 * @see docs/design/ui-wording.md
 * @module
 */

export const TELOP_TITLE = 'テロップの読み取り';
export const TELOP_LEAD =
  '番組の画面に出る文字（テロップ）を読み取って、字幕や音声にない言葉も検索できるようにします。変換が完了した番組と、予約で録画した番組、残した番組のうち、選択したジャンルの番組が対象です。録画サーバーにNVIDIAのGPUがあることを、強くおすすめします。GPUがないと処理に時間がかかり、すべての番組には追いつきません。';

/** 文字起こしの画面（追加していないときの送り先と、先に行っているときのリンク） */
export const TRANSCRIPT_PAGE_HREF = '/settings/transcripts';
export const TRANSCRIPT_PAGE_LINK_LABEL = '音声の文字起こしの状態を表示';
export const OPEN_TRANSCRIPT_PAGE_LABEL = '音声の文字起こしを開く';

/* ---- 状態のカード ---- */

export const TELOP_STATUS_TITLE = '読み取りの状態';
export const TELOP_UNREADABLE_TEXT =
  '読み取りの状況の取得に失敗しました。録画サーバーが動作しているか確認して、しばらくしてから、もう一度開いてください。';

export const TELOP_ABSENT_TEXT =
  'テロップの読み取りは、音声の文字起こしと一緒に追加されます。このMiruneには、音声の文字起こしが追加されていません。';
export const TELOP_ABSENT_HOWTO = '追加の方法は、「音声の文字起こし」の画面で確認できます。';

export const TELOP_PREPARING_TEXT =
  'テロップの読み取りの準備中です。準備が完了すると、自動で読み取りを開始します。';
/** 取得中は進捗バー・量・速さ・残りを出さない（データが小さく、すぐ終わる） */
export const TELOP_DOWNLOADING_TEXT =
  'テロップの読み取りに必要なデータの取得中です。取得が完了すると、自動で読み取りを開始します。';
export const TELOP_FETCH_RETRY_NOTE =
  '1時間ごとに自動で再実行します。すぐに再実行するときは「もう一度取得する」を選択してください。';

/**
 * 取得の失敗の理由の文。asrが返す種類から作り、生の文は出さない。
 *
 * @param kind asrが返す失敗の種類（`network`、`space`、`checksum`）。ほかの値やnullは一般の文にする
 * @returns 失敗の文
 */
export function telopFetchFailureText(kind: string | null): string {
  const reason =
    kind === 'network'
      ? 'インターネットに接続できません。'
      : kind === 'space'
        ? '保存先の空き容量が不足しています。'
        : kind === 'checksum'
          ? '取得したデータが壊れていました。'
          : '取得中に問題が発生しました。';
  return `テロップの読み取りに必要なデータを取得できませんでした。${reason}`;
}

export const TELOP_IDLE_TEXT =
  '対象の番組は、すべて読み取りが完了しています。新しい番組は、変換と音声の文字起こしのあとに読み取ります。';
export const TELOP_OFF_TEXT =
  'テロップの読み取りはオフです。新しい番組の読み取りは行いません。読み取り済みの番組は、そのまま検索できます。';
export const TELOP_ORDER_NOTE =
  '新しい番組から順に読み取ります。変換待ちや文字起こし待ちの番組があるあいだは、変換と音声の文字起こしを先に行います。';
export const TELOP_FALLING_BEHIND_TEXT =
  '読み取りの処理が放送に間に合っていません。新しい番組から先に読み取るため、古い番組は読み取りの前に自動削除される場合があります。ジャンルを絞ると、追いつきやすくなります。';

export const TELOP_TILE_WAITING = '読み取り待ち';
export const TELOP_FACT_DONE_TOTAL = '読み取り済み';

/**
 * 止まっている理由（`blocked`の値）の文。`transcribing`（音声の文字起こしを先に行っている）はテロップにのみある理由で、
 * 文字起こしの画面へのリンクを添える（`blockedHasTranscriptLink`）。理由を知らない値は、ほかの処理を優先している、と言う。
 *
 * @param blocked 止まっている理由
 * @param window 変換を行う時間帯の開始と終了の時。時間帯が不明ならnull
 * @returns 理由の文
 */
export function telopBlockedText(
  blocked: string,
  window: { start: number; end: number } | null,
): string {
  switch (blocked) {
    case 'transcribing':
      return '音声の文字起こしを先に行っているため、テロップの読み取りは待機中です。文字起こし待ちの番組がなくなると、続きから再開します。';
    case 'convert_waiting':
    case 'converting':
      return '変換待ちの番組があるため、テロップの読み取りは待機中です。変換が完了すると、続きから再開します。';
    case 'viewing':
      return '番組を再生しているため、テロップの読み取りは待機中です。再生が終わると、続きから再開します。';
    case 'draining':
      return '更新のため、テロップの読み取りは待機中です。更新が完了すると、続きから再開します。';
    case 'window': {
      const range = window === null ? '' : `（${window.start}:00〜${window.end}:00）`;
      const next = window === null ? '' : `次は${window.start}:00から開始します。`;
      return `変換を行う時間帯${range}以外のため、テロップの読み取りは待機中です。${next}`;
    }
    default:
      return 'ほかの処理を優先しているため、テロップの読み取りは待機中です。続きから再開します。';
  }
}
/**
 * 止まっている理由が、文字起こしの画面へのリンクを添えるものか。
 *
 * @param blocked 止まっている理由。止まっていなければnull
 * @returns 文字起こしを先に行っているならtrue
 */
export const blockedHasTranscriptLink = (blocked: string | null): boolean =>
  blocked === 'transcribing';

/* ---- 失敗した番組 ---- */

/**
 * 読み取りに失敗した番組があるときの注意の文。
 *
 * @param count 失敗した番組の数
 * @returns 注意の文
 */
export const telopFailedNoticeText = (count: number): string =>
  `テロップの読み取りに失敗した番組が${count}件あります。`;
/**
 * 失敗した番組の一覧（折りたたみ）の見出し。
 *
 * @param count 失敗した番組の数
 * @returns 見出し
 */
export const telopFailedFoldTitle = (count: number): string =>
  `読み取りに失敗した番組（${count}件）`;
export const TELOP_FAILED_RETRY_LABEL = '読み取りを再実行する';
export const TELOP_FAILED_RETRY_STARTED_TEXT = '読み取りを再実行します。順番が来ると開始します。';

/**
 * 失敗の理由の文。`recording_telops.error`の生の文は出さず、映像を読めなかった場合のみ分ける。
 *
 * @param error `recording_telops.error`の値。なければnull
 * @returns 理由の文
 */
export function telopFailureReasonText(error: string | null): string {
  if (error !== null && /ファイル|映像|ENOENT|ffmpeg|ffprobe/i.test(error)) {
    return '番組の映像の読み取りに失敗しました。';
  }
  return '読み取りの途中で問題が発生しました。';
}

/* ---- 設定のカード ---- */

export const TELOP_SETTINGS_TITLE = '読み取りの設定';
export const TELOP_ENABLED_LABEL = 'テロップの読み取りを行う';
export const TELOP_ENABLED_NOTE =
  'オフにすると、新しい番組の読み取りを行いません。読み取り済みの番組は、オフのあいだも検索できます。';
export const TELOP_ENABLED_OFF_DONE_TEXT =
  'オフにしました。読み取り済みの番組は、そのまま検索できます。';
export const TELOP_ENABLED_ON_DONE_TEXT = 'オンにしました。新しい番組から順に読み取ります。';
export const TELOP_GENRES_TITLE = 'テロップを読み取るジャンル';
export const TELOP_GENRES_NOTE =
  '選択したジャンルの番組のテロップを読み取ります。最初は「情報・ワイドショー」「バラエティ」「ドキュメンタリー・教養」を選択してあります。通販の番組は対象外です。ジャンルの情報がない番組は「その他」として扱います。';
export const TELOP_GENRES_LOCKED_NOTE =
  '「ニュース・報道」は、為替や株価のように常時表示される内容が多く読み取られるため、現在は選択できません。';
export const TELOP_GENRES_LOCKED_BADGE = '準備中';
export const TELOP_GENRES_PRESET = '最初の選択に戻す';
export const TELOP_GENRES_NONE_TEXT = 'ジャンルを選択していないため、読み取りは行いません。';

/**
 * 解除するジャンルがあるときの確認の文（1行ずつ）。
 *
 * @param removedNames 解除するジャンルの名前
 * @param count 消える読み取りの数。数えられない、または0なら数を入れない
 * @returns 確認の文の各行
 */
export function telopGenreConfirmLines(
  removedNames: readonly string[],
  count: number | null,
): string[] {
  const names = removedNames.map((name) => `「${name}」`).join('');
  const target =
    count === null || count === 0 ? 'このジャンルの番組' : `このジャンルの番組（${count}件）`;
  return [
    `${names}を解除すると、${target}は読み取った結果が削除され、テロップでは検索できなくなります。`,
    'もう一度選択したときは、最初から読み取ります。',
  ];
}

/** 保存した旨の文 */
const SAVED = '保存しました。';
/** ジャンルを解除したときに添える文 */
const REMOVED =
  '解除したジャンルの番組は読み取った結果が削除され、テロップでは検索できなくなります。';
/** ジャンルを追加したときに添える文 */
const ADDED = '追加したジャンルの番組を、新しい番組から順に読み取ります。';

/**
 * ジャンルを保存したあとの知らせ。
 *
 * @param before 保存前のジャンルの大分類の番号
 * @param after 保存後のジャンルの大分類の番号
 * @returns 知らせの文。解除や追加があれば、その説明を添える
 */
export function telopGenresSavedText(before: readonly number[], after: readonly number[]): string {
  const removed = before.some((lv1) => !after.includes(lv1));
  const added = after.some((lv1) => !before.includes(lv1));
  return `${SAVED}${removed ? REMOVED : ''}${added ? ADDED : ''}`;
}

/* ---- 「処理の状況」の1行 ---- */

export const TELOP_PROCESSING_GROUP_TITLE = 'テロップの読み取り';
export const TELOP_PROCESSING_LINK_LABEL = 'テロップの読み取りの状態を表示';
export const TELOP_PROCESSING_UNREADABLE_TEXT = 'テロップの読み取りの状況の取得に失敗しました。';

/* ---- 最近の読み取りのカード ---- */

export const TELOP_RECENT_TITLE = '最近の読み取り';
export const TELOP_RECENT_CURRENT_TITLE = '読み取り中の番組';
export const TELOP_RECENT_CURRENT_EMPTY = '現在、読み取り中の番組はありません。';
export const TELOP_RECENT_WAITING_TITLE = '読み取り待ちの番組';
export const TELOP_RECENT_DONE_TITLE = '最近完了した読み取り';
export const TELOP_RECENT_DONE_EMPTY = '読み取りが完了した番組は、まだありません。';
export const TELOP_CURRENT_RUNNING_LABEL = '読み取り中';
export const TELOP_NO_TELOP = 'テロップなし';

/**
 * 読み取り待ちの番組を載せきれないときの文。
 *
 * @param count 載せきれなかった読み取り待ちの数
 * @returns 文
 */
export const telopWaitingMoreText = (count: number): string =>
  `ほか${count.toLocaleString('ja-JP')}件が読み取り待ちです。`;
/**
 * 検索で当たる場面の数（検索のバッジ「テロップ 1場面」と同じ数え方）。
 *
 * @param count 場面の数
 * @returns 表示の文。0なら、テロップが残らなかった番組の文
 */
export const telopSceneCountText = (count: number): string =>
  count > 0 ? `${count.toLocaleString('ja-JP')}場面` : TELOP_NO_TELOP;
