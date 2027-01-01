/**
 * 予約で録った番組の手での削除。
 *
 * 削除は取り消せないので、「消してよいか」の判定は副作用のないこの関数に閉じ込め、webの受付とworkerの実行の
 * 両方が同じ判定を使う。全録の番組（origin = 'timeshift'）は対象にしない：消えるのは自動削除のみ。
 *
 * @module
 */

/** 手での削除を判定するための、番組の実体の最小の形 */
export interface ManualDeleteMedia {
  /** 放送画質（broadcast）か変換済み（converted）か */
  kind: 'broadcast' | 'converted';
  /** 実体の状態 */
  status: string;
  /** 実体の元（`reservation`は予約で録ったもの、`timeshift`は全録） */
  origin: string;
  /** 削除した時刻。削除されていなければnull */
  deletedAt: Date | null;
}

/** 変換の途中（待ち・切り出し・変換・検証）。手での削除では、取り消してから消す */
export const MANUAL_DELETE_CONVERTING = ['queued', 'extracting', 'encoding', 'verifying'] as const;

/**
 * 手で削除できる実体の元か：予約・視聴用の録画の仕組み（reservation）で録ったもの
 *
 * @param origin 実体の元
 * @returns 手で削除できる元ならtrue
 */
export const isManuallyDeletableOrigin = (origin: string): boolean => origin === 'reservation';

/**
 * 手で削除できる、ファイルのある実体か：予約で録ったDR（recorded）と、その変換済み（ready）
 *
 * @param media 実体
 * @returns 該当すればtrue
 */
const isDeletableFile = (media: ManualDeleteMedia): boolean =>
  media.kind === 'broadcast' ? media.status === 'recorded' : media.status === 'ready';

/**
 * 変換の途中の実体か
 *
 * @param media 実体
 * @returns 変換の途中ならtrue
 */
const isConverting = (media: ManualDeleteMedia): boolean =>
  media.kind === 'converted' &&
  (MANUAL_DELETE_CONVERTING as readonly string[]).includes(media.status);

/** 手での削除の判定結果 */
export type ManualDeleteVerdict =
  /** 消せる。filesはファイルのある実体の数、convertingは取り消す変換の数 */
  | { kind: 'ok'; files: number; converting: number }
  /** 消せる実体が何もない（番組がない、すでに消えている） */
  | { kind: 'none' }
  /** 全録の番組（予約で録った実体がない）。自動削除のみ */
  | { kind: 'not_reserved' }
  /** 録画中（実体が録画中、または予約が録画中）。予約を取り消してから */
  | { kind: 'recording' };

/**
 * 番組の実体（削除済みを含めてよい）から、手で削除できるかを決める。
 *
 * @param media 番組の実体
 * @param options `reservationRecording`は、この番組の予約が録画中であること（実体ができる前でも、録画中は消せない）
 * @returns 判定結果
 */
export function judgeManualDelete(
  media: readonly ManualDeleteMedia[],
  options: { reservationRecording: boolean },
): ManualDeleteVerdict {
  const live = media.filter((m) => m.deletedAt === null);
  const reserved = live.filter((m) => isManuallyDeletableOrigin(m.origin));
  if (
    options.reservationRecording ||
    reserved.some(
      (m) => m.kind === 'broadcast' && (m.status === 'recording' || m.status === 'recording_file'),
    )
  ) {
    return { kind: 'recording' };
  }
  const files = reserved.filter(isDeletableFile).length;
  const converting = reserved.filter(isConverting).length;
  if (files + converting === 0) {
    // 全録の実体だけが生きている番組と、何もない番組を分ける
    return live.length > 0 && reserved.length === 0 ? { kind: 'not_reserved' } : { kind: 'none' };
  }
  return { kind: 'ok', files, converting };
}
