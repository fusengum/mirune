/**
 * 番組表で、番組ごとの状態・色・配置を決める。副作用のない関数だけを置く。
 * 画面に出す言葉は利用者の言葉にする（内部の状態名は出さない）。
 *
 * @module
 */
import { describeGenres, genreMajorName } from '@mirune/shared/domain';
import { type KeepRetention, earliestExpiry } from './keep-expiry';
import {
  isConverting,
  isLiveBroadcast,
  isLiveConverted,
  isPlayableBroadcast,
  isRecordingBroadcast,
  isReservedOrigin,
  isStoredBroadcast,
} from './media-states';

/** 番組に紐づく実体（変換済み・DR（放送画質））のうち、状態の判定に要るもの */
export interface GuideMedia {
  /** 実体のID */
  id: number;
  /** 種類。`broadcast`はDR（放送画質）、`converted`は変換済み */
  kind: 'broadcast' | 'converted';
  /** 実体の状態（`program_media.status`の値） */
  status: string;
  /** 削除済み（deleted_atがある） */
  deleted: boolean;
  /** 変換済みの本体のファイルのパスがある */
  hasPath: boolean;
  /** 自動削除の期限（expires_at）。変換済みと、DR（放送画質）のコピー・予約で録ったDRにある。ほかはnull */
  expiresAt: Date | null;
  /** どの仕組みで録ったか（timeshift／reservation／edcb）。省けば全録 */
  origin?: string;
  /** 変換の代わりにDR（放送画質）を保存先へ残すマーカー（fallback_copy_at）がある */
  fallbackCopy?: boolean;
  /** 変換しない理由（`convert_skip_reason`。DRの行のみ）。`dr_store`はDR（放送画質）のまま残す番組。省けばnull */
  skipReason?: string | null;
}

/**
 * 残すのをやめたあとに自動削除の対象になる実体の期限を求める。変換済み（再生できるもの）とDR（放送画質）のコピー、
 * それぞれいちばん早いものを返す。録画が分かれて複数あっても、1つでも過ぎていれば次の自動削除で消えるため。
 *
 * @param media 番組の実体
 * @returns 変換済みとDR（放送画質）の、それぞれの期限
 */
export function keepRetentionOf(media: readonly GuideMedia[]): KeepRetention {
  const live = media.filter((m) => !m.deleted);
  return {
    converted: earliestExpiry(
      live
        .filter((m) => m.kind === 'converted' && m.status === 'ready' && m.hasPath)
        .map((m) => m.expiresAt),
    ),
    broadcast: earliestExpiry(
      live
        .filter((m) => m.kind === 'broadcast' && isStoredBroadcast(m.status))
        .map((m) => m.expiresAt),
    ),
  };
}

/**
 * 予約で録った番組か（実体のどれかが予約の録画）。マーカー「予約」と「予約で録画した番組です。」に使う。
 *
 * @param media 番組の実体
 * @returns 消えていない実体に予約の録画があれば`true`
 */
export const hasReservedRecording = (media: readonly GuideMedia[]): boolean =>
  media.some((m) => !m.deleted && isReservedOrigin(m.origin));

/** 番組の状態（画面に出す状態の種類） */
export type ProgramStatus =
  /** 変換済み。押すと再生画面へ */
  | { kind: 'converted'; mediaId: number }
  | { kind: 'converting' }
  | { kind: 'queued' }
  | { kind: 'failed' }
  /** 変換に失敗し、DR（放送画質）を保存先へ残している */
  | { kind: 'failed_kept' }
  /** 利用者が変換を取り消し、DR（放送画質）のみが残っている */
  | { kind: 'cancelled' }
  /** 放送画質の記録があり、変換版がまだない */
  | { kind: 'broadcast_only' }
  /** DR（放送画質）のまま残す番組（変換しない。docs/design/dr-store.md §16.5） */
  | { kind: 'dr_stored' }
  /** いま録画している */
  | { kind: 'recording' }
  /** まだ放送されていない */
  | { kind: 'upcoming' }
  /** 録っていない（none）、または消えた（gone） */
  | { kind: 'missing'; reason: 'none' | 'gone' };

/** 番組の状態と、それに付く判定 */
export interface ProgramState {
  /** 状態の種類 */
  status: ProgramStatus;
  /** 放送画質の記録が残っている（変換済みでも、残っていればtrue） */
  hasBroadcast: boolean;
  /** 放送画質で再生できる（録画中を含む）記録の実体の番号。なければnull */
  broadcastMediaId: number | null;
  /** 保存できる（消えていない実体がある） */
  canKeep: boolean;
  /** 録っていない、または消えた番組。薄く出す */
  dim: boolean;
  /** DRのみの番組で、変換しない理由がまだ決まっていない（これから変換される見込み）。理由のある番組はfalse */
  convertLater: boolean;
}

/**
 * 番組と、その実体から、表に出す状態を決める。
 * 録画中のDR（放送画質）があれば録画中。次に変換済みの状態（変換済み → 変換中 → 変換待ち → 変換できなかった）、
 * 次にDR（放送画質）、なければ録っていない。
 * 変換済みが複数ある（録画が途中で分かれた）ときは、1つでも変換済みなら変換済みとする。
 *
 * @param input 番組の実体、番組の開始、現在の時刻
 * @returns 番組の状態
 */
export function decideProgramState(input: {
  media: readonly GuideMedia[];
  startAt: Date;
  now: Date;
}): ProgramState {
  const converted = input.media.filter((m) => m.kind === 'converted' && !m.deleted);
  const ready = converted.filter((m) => m.status === 'ready' && m.hasPath);
  const hasBroadcast = input.media.some(
    (m) => m.kind === 'broadcast' && !m.deleted && isLiveBroadcast(m.status),
  );
  const playableBroadcast = input.media.find(
    (m) => m.kind === 'broadcast' && !m.deleted && isPlayableBroadcast(m.status),
  );
  const canKeep =
    converted.some((m) => isLiveConverted(m.status)) ||
    input.media.some((m) => m.kind === 'broadcast' && !m.deleted && isLiveBroadcast(m.status));

  const result = (status: ProgramStatus): ProgramState => ({
    status,
    hasBroadcast,
    broadcastMediaId: playableBroadcast?.id ?? null,
    canKeep,
    // 再生できない番組は薄くして、後ろの斜線を透かす（見られる番組だけが色付きで残る）。
    // 放送画質が残っている番組は、変換が終わっていなくても再生できる
    dim: status.kind !== 'converted' && playableBroadcast === undefined,
    convertLater: !input.media.some(
      (m) =>
        m.kind === 'broadcast' && !m.deleted && m.skipReason !== null && m.skipReason !== undefined,
    ),
  });

  // 録画が途中で分かれて続きを録画しているときは、前半が変換済みでも「録画中」を出す
  if (
    input.media.some((m) => m.kind === 'broadcast' && !m.deleted && isRecordingBroadcast(m.status))
  ) {
    return result({ kind: 'recording' });
  }
  const firstReady = ready[0];
  if (firstReady !== undefined) return result({ kind: 'converted', mediaId: firstReady.id });
  if (converted.some((m) => isConverting(m.status))) return result({ kind: 'converting' });
  if (converted.some((m) => m.status === 'queued')) return result({ kind: 'queued' });
  if (converted.some((m) => m.status === 'failed')) {
    const kept = input.media.some(
      (m) =>
        m.kind === 'broadcast' && !m.deleted && m.fallbackCopy === true && m.status === 'copied',
    );
    return result({ kind: kept ? 'failed_kept' : 'failed' });
  }
  // DR（放送画質）のまま残す番組。切り替えで変換を取り下げた番組も、取り消しではなくこの状態
  if (
    hasBroadcast &&
    input.media.some(
      (m) =>
        m.kind === 'broadcast' &&
        !m.deleted &&
        isLiveBroadcast(m.status) &&
        m.skipReason === 'dr_store',
    )
  ) {
    return result({ kind: 'dr_stored' });
  }
  if (hasBroadcast && converted.some((m) => m.status === 'cancelled')) {
    return result({ kind: 'cancelled' });
  }
  if (hasBroadcast) return result({ kind: 'broadcast_only' });
  if (input.startAt.getTime() > input.now.getTime()) return result({ kind: 'upcoming' });
  return result({ kind: 'missing', reason: input.media.length > 0 ? 'gone' : 'none' });
}

/**
 * 状態のバッジの色（詳細の画面。Badgeのtone）を決める。変換の失敗は危険、DRのみは放送画質の色にする。
 *
 * @param kind 状態の種類
 * @returns バッジの色
 */
export function statusTone(kind: ProgramStatus['kind']): 'danger' | 'broadcast' | 'plain' {
  switch (kind) {
    case 'failed':
      return 'danger';
    case 'broadcast_only':
    case 'cancelled':
    case 'failed_kept':
      return 'broadcast';
    default:
      return 'plain';
  }
}

/**
 * 画面に出す状態の名前（バッジ・詳細）を返す。主な表示は「見られるか」で、変換したかどうかは出さない。
 *
 * @param status 状態
 * @returns 状態の名前
 */
export function statusLabel(status: ProgramStatus): string {
  switch (status.kind) {
    case 'converted':
    case 'dr_stored':
      return '再生できます';
    case 'converting':
      return '変換中';
    case 'queued':
      return '変換待ち';
    case 'failed':
      return '変換に失敗しました';
    case 'broadcast_only':
    case 'cancelled':
    case 'failed_kept':
      return 'DRのみ';
    case 'recording':
      return '録画中';
    case 'upcoming':
      return '放送前';
    case 'missing':
      return status.reason === 'gone' ? '削除されました' : '録画していません';
  }
}

/**
 * 詳細に添える説明の文（ですます調）を返す。
 *
 * @param state 番組の状態
 * @returns 説明の文。説明が要らない状態はnull
 */
export function statusNote(state: ProgramState): string | null {
  const { status, hasBroadcast } = state;
  const playable = state.broadcastMediaId !== null;
  switch (status.kind) {
    case 'converted':
      return null;
    case 'dr_stored':
      return 'この番組は変換せずに、DR（放送画質）のまま残します。';
    case 'converting':
      return playable
        ? '変換中です。DR（放送画質）で再生できます。'
        : '変換中です。完了すると再生できるようになります。';
    case 'queued':
      return playable
        ? '変換の順番待ちです。DR（放送画質）で再生できます。'
        : '変換の順番待ちです。完了すると再生できるようになります。';
    case 'failed':
      if (playable)
        return '変換に失敗しました。DR（放送画質）の録画は残っているため、DR（放送画質）で再生できます。';
      return hasBroadcast
        ? '変換に失敗しました。DR（放送画質）の録画は残っています。'
        : '変換に失敗しました。';
    case 'failed_kept':
      return '変換に失敗したため、DR（放送画質）で残しています。';
    case 'broadcast_only': {
      // 変換しない理由が決まっている番組（残す時間帯の外など）には、「変換はこれから」と言わない
      const later = state.convertLater ? '変換はこれから行われます。' : '';
      return playable
        ? `DR（放送画質）の録画のみが残っています。DR（放送画質）で再生できます。${later}`
        : `DR（放送画質）の録画のみが残っています。${later}`;
    }
    case 'cancelled':
      return playable
        ? '変換は取り消されています。DR（放送画質）で再生できます。'
        : '変換は取り消されています。DR（放送画質）の録画のみが残っています。';
    case 'recording':
      return playable ? '現在録画中です。最初から再生できます。' : '現在録画中です。';
    case 'upcoming':
      return 'まだ放送されていません。';
    case 'missing':
      return status.reason === 'gone'
        ? 'この番組の録画は、保持期間を過ぎたため削除されました。'
        : 'この番組は録画していないため、再生できません。';
  }
}

/**
 * 再生の入口。DR（放送画質）が残っていればそれ、なければ変換済みの再生画面へ（どちらを開くかは再生画面が決める。
 * 変換済みの番号から入っても、DR（放送画質）が残っていればDR（放送画質）で始まる）。再生できなければ出さない。
 */
export type PlayAction = { kind: 'watch'; mediaId: number } | { kind: 'none' };

/**
 * 番組の状態から、再生の入口を決める。
 *
 * @param state 番組の状態
 * @returns 再生の入口。再生できなければ`none`
 */
export function playActionOf(state: ProgramState): PlayAction {
  if (state.status.kind === 'converted') return { kind: 'watch', mediaId: state.status.mediaId };
  if (state.broadcastMediaId !== null) return { kind: 'watch', mediaId: state.broadcastMediaId };
  return { kind: 'none' };
}

/** 番組表のジャンルの色の一覧 */
export const genreTones = [
  'news',
  'drama',
  'variety',
  'sports',
  'anime',
  'info',
  'music_movie',
  'none',
] as const;
/** 番組表のジャンルの色 */
export type GenreTone = (typeof genreTones)[number];

/** 放送のジャンル（大分類）→ 番組表の色。分類にない（その他・拡張）は色なし */
const toneByLv1: Record<number, GenreTone> = {
  0: 'news', // ニュース・報道
  1: 'sports',
  2: 'info', // 情報・ワイドショー
  3: 'drama',
  4: 'music_movie', // 音楽
  5: 'variety',
  6: 'music_movie', // 映画
  7: 'anime', // アニメ・特撮
  8: 'info', // ドキュメンタリー・教養
  9: 'info', // 劇場・公演
  10: 'info', // 趣味・教育
  11: 'info', // 福祉
};

/**
 * ジャンルの大分類（lv1）から、番組表の色を決める。
 *
 * @param lv1 大分類の番号
 * @returns 番組表の色。分類にない番号は`none`
 */
export function toneOfLv1(lv1: number): GenreTone {
  return toneByLv1[lv1] ?? 'none';
}

/**
 * 番組のジャンル（`[{ lv1, lv2 }]`）の先頭（主なジャンル）で色を決める。付属情報の種別（拡張）は飛ばす。
 *
 * @param genres 番組のジャンル（`programs.genres`の値）
 * @returns 番組表の色。ジャンルがなければ`none`
 */
export function genreTone(genres: unknown): GenreTone {
  const main = describeGenres(genres)[0];
  return main === undefined ? 'none' : toneOfLv1(main.lv1);
}

/** 凡例の色の名前（凡例に並べる順）。色ごとに、その色になる大分類をまとめて見せる */
const legendOrder: readonly { tone: GenreTone; label: string }[] = [
  { tone: 'news', label: 'ニュース' },
  { tone: 'sports', label: 'スポーツ' },
  { tone: 'drama', label: 'ドラマ' },
  { tone: 'variety', label: 'バラエティ' },
  { tone: 'anime', label: 'アニメ・特撮' },
  { tone: 'music_movie', label: '音楽・映画' },
  { tone: 'info', label: '情報・教養ほか' },
  { tone: 'none', label: 'その他' },
];

/** 凡例の1つ分 */
export interface GenreLegendEntry {
  /** 色 */
  tone: GenreTone;
  /** 色の名前 */
  label: string;
  /** その色になる大分類の名前（マウスを載せたときの説明に使う） */
  members: string[];
}

/**
 * 番組表の色の凡例を作る。
 *
 * @returns 凡例（並べる順）
 */
export function genreLegend(): GenreLegendEntry[] {
  return legendOrder.map(({ tone, label }) => ({
    tone,
    label,
    members: Object.keys(toneByLv1)
      .map(Number)
      .filter((lv1) => toneByLv1[lv1] === tone)
      .flatMap((lv1) => genreMajorName(lv1) ?? []),
  }));
}

/** 表の上に置いた番組1つ分 */
export interface Placed<T> {
  /** 置いた番組 */
  item: T;
  /** 日の始まりからの分（表の上から） */
  startMin: number;
  /** 日の始まりからの分（表の上から） */
  endMin: number;
  /** 番組の開始が、この日の始まりより前 */
  continuesBefore: boolean;
  /** 番組の終了が、この日の終わりより後 */
  continuesAfter: boolean;
}

/**
 * 1局の番組を、表の上の位置（分）にする。
 * - 日の始まりと終わりで切る（日をまたぐ番組は両方の日に出る）
 * - 番組情報が重なっているとき（延長の途中など）は、あとから始まる番組を優先し、前の番組の終わりを切り詰める
 * - 長さが0になった番組は出さない
 *
 * @param items 1局の番組
 * @param from その日の始まり
 * @param to その日の終わり
 * @returns 位置を決めた番組（開始の順）
 */
export function layoutColumn<T extends { startAt: Date; endAt: Date }>(
  items: readonly T[],
  from: Date,
  to: Date,
): Placed<T>[] {
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const sorted = items
    .filter((i) => i.endAt.getTime() > fromMs && i.startAt.getTime() < toMs)
    .sort(
      (a, b) => a.startAt.getTime() - b.startAt.getTime() || b.endAt.getTime() - a.endAt.getTime(),
    );

  const placed: Placed<T>[] = [];
  sorted.forEach((item, index) => {
    const startMs = Math.max(item.startAt.getTime(), fromMs);
    let endMs = Math.min(item.endAt.getTime(), toMs);
    const next = sorted[index + 1];
    // 次の番組が同じ時刻に始まるときは、そちらを残す（この番組は長さ0になって消える）
    if (next !== undefined) endMs = Math.min(endMs, Math.max(next.startAt.getTime(), fromMs));
    if (endMs <= startMs) return;
    placed.push({
      item,
      startMin: (startMs - fromMs) / 60_000,
      endMin: (endMs - fromMs) / 60_000,
      continuesBefore: item.startAt.getTime() < fromMs,
      continuesAfter: item.endAt.getTime() > toMs,
    });
  });
  return placed;
}
