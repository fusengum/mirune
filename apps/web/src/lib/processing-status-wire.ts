/**
 * 「処理の状況」のデータ（変換・CMスキップ・残した番組のDR）と、JSONで運ぶときの形。
 * 画面（ProcessingStatusView）は、最初はサーバーで読んだものを使い、そのあとは /api/status/processing を取り直して差し替える。
 * 時刻（Date）はJSONで文字列になるので、受け取ったら戻す。ブラウザでも使うので、DBには触れない
 *
 * @see docs/design/settings.md §12
 * @module
 */
import type { CaptionStatus } from './caption-status';
import type { CmStatus } from './cm-status';
import type { ConvertStatus } from './convert-status';
import { EMPTY_EXPORT_STATUS, type ExportProcessingStatus } from './export-status-wire';
import type { KeepCopyStatus } from './keep-copy-status';
import { EMPTY_STORE_COPY_STATUS, type StoreCopyStatus } from './store-copy-status-wire';
import type { TelopLine } from './telop-status-wire';
import type { TranscriptLine } from './transcript-status-wire';

/** 「処理の状況」のデータ */
export interface ProcessingStatus {
  /** 番組の残し方。古いAPIの応答にはない（変換して残すとして読む） */
  storeMode: 'convert' | 'dr';
  /** 処理中の録画（字幕・文字起こし・テロップ）の番号から番組名への対応。古いAPIの応答にはない（空として読む） */
  recordingNames: Record<number, string>;
  /** 変換の状況 */
  convert: ConvertStatus;
  /** CMスキップの状況 */
  cm: CmStatus;
  /** 残した番組のDR（放送画質）のコピーの状況 */
  keepCopy: KeepCopyStatus;
  /** DR（放送画質）のまま残す処理の状況（変換して残す間は空） */
  storeCopy: StoreCopyStatus;
  /** 字幕の取り出しの状況 */
  caption: CaptionStatus;
  /** 音声の文字起こしの1行（追加していなければ出さない）。古いAPIの応答にはない */
  transcript: TranscriptLine;
  /** テロップの読み取りの1行（追加していなければ出さない）。古いAPIの応答にはない */
  telop: TelopLine;
  /** 録画のバックアップの状況（バックアップ先がなければ出さない）。古いAPIの応答にはない */
  export: ExportProcessingStatus;
}

const date = (value: unknown): Date => new Date(value as string);
const dateOrNull = (value: unknown): Date | null => (value === null ? null : date(value));

/**
 * 変換中・変換待ちの行のキー。番組（メディア）のidで安定させる
 *
 * @param item 行の項目
 * @returns 行のキー
 */
export const convertRowKey = (item: { mediaId: number }): string => `m${item.mediaId}`;
/**
 * 最近完了した変換の行のキー。同じ番組を変換し直した記録を分けるため、終わった時刻を添える
 *
 * @param item 行の項目
 * @returns 行のキー
 */
export const recentRowKey = (item: { mediaId: number; finishedAt: Date }): string =>
  `m${item.mediaId}-${item.finishedAt.getTime()}`;

const program = <T extends { startAt: unknown }>(item: T) => ({
  ...item,
  startAt: date(item.startAt),
});
const cancellable = <T extends { startAt: unknown; overwriteAt: unknown }>(item: T) => ({
  ...program(item),
  overwriteAt: dateOrNull(item.overwriteAt),
});

/**
 * JSONで受けた変換の状況の時刻を、Dateに戻す
 *
 * @param convert JSONで受けた変換の状況
 * @returns 時刻をDateに戻した変換の状況
 */
export function reviveConvertStatus(convert: Wire<ConvertStatus>): ConvertStatus {
  return {
    ...convert,
    active: convert.active.map(cancellable),
    queuedTop: convert.queuedTop.map(cancellable),
    recent: convert.recent.map((item) => ({
      ...program(item),
      finishedAt: date(item.finishedAt),
    })),
    cancelled: convert.cancelled.map(program),
    generatedAt: date(convert.generatedAt),
  };
}

/**
 * JSONで受けたCMスキップの状況の時刻を、Dateに戻す
 *
 * @param cm JSONで受けたCMスキップの状況
 * @returns 時刻をDateに戻したCMスキップの状況
 */
export function reviveCmStatus(cm: Wire<CmStatus>): CmStatus {
  return {
    ...cm,
    detect: {
      ...cm.detect,
      active: cm.detect.active.map((item) => ({ ...item, startAt: dateOrNull(item.startAt) })),
    },
    failures: {
      ...cm.failures,
      items: cm.failures.items.map((item) => ({
        ...item,
        startAt: dateOrNull(item.startAt),
        at: date(item.at),
      })),
    },
  };
}

/**
 * JSONで受けた残した番組のDRの状況の時刻を、Dateに戻す
 *
 * @param keepCopy JSONで受けた残した番組のDRの状況
 * @returns 時刻をDateに戻した状況
 */
export function reviveKeepCopyStatus(keepCopy: Wire<KeepCopyStatus>): KeepCopyStatus {
  return { ...keepCopy, copying: keepCopy.copying.map(program) };
}

/**
 * JSONで受けたDR（放送画質）のまま残す処理の状況の時刻を、Dateに戻す
 *
 * @param storeCopy JSONで受けた状況
 * @returns 時刻をDateに戻した状況
 */
export function reviveStoreCopyStatus(storeCopy: Wire<StoreCopyStatus>): StoreCopyStatus {
  return {
    ...storeCopy,
    active: storeCopy.active.map(program),
    failures: storeCopy.failures.map(program),
  };
}

/**
 * JSONで受けた状況を、時刻をDateに戻して画面で使う形にする。形が違えばnull
 *
 * @param body JSONで受けた本文
 * @returns 画面で使う形。形が違えばnull
 */
export function reviveProcessingStatus(body: unknown): ProcessingStatus | null {
  if (typeof body !== 'object' || body === null) return null;
  const wire = body as {
    storeMode?: 'convert' | 'dr';
    recordingNames?: Record<number, string>;
    storeCopy?: Wire<StoreCopyStatus>;
    convert?: Wire<ConvertStatus>;
    cm?: Wire<CmStatus>;
    keepCopy?: Wire<KeepCopyStatus>;
    caption?: CaptionStatus;
    transcript?: TranscriptLine;
    telop?: TelopLine;
    export?: Wire<ExportProcessingStatus>;
  };
  if (
    wire.convert === undefined ||
    wire.cm === undefined ||
    wire.keepCopy === undefined ||
    wire.caption === undefined
  ) {
    return null;
  }
  return {
    storeMode: wire.storeMode === 'dr' ? 'dr' : 'convert',
    recordingNames: wire.recordingNames ?? {},
    convert: reviveConvertStatus(wire.convert),
    cm: reviveCmStatus(wire.cm),
    keepCopy: reviveKeepCopyStatus(wire.keepCopy),
    storeCopy:
      wire.storeCopy === undefined
        ? EMPTY_STORE_COPY_STATUS
        : reviveStoreCopyStatus(wire.storeCopy),
    caption: wire.caption,
    transcript: wire.transcript ?? { visible: false, readable: true, waiting: 0, running: 0 },
    telop: wire.telop ?? { visible: false, readable: true, waiting: 0, running: 0 },
    export:
      wire.export === undefined
        ? EMPTY_EXPORT_STATUS
        : { ...wire.export, active: wire.export.active.map(program) },
  };
}

/** JSONになったときの形（時刻は文字列）。引数の形を絞るためのもの */
export type Wire<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

/**
 * JSONを通した形にする（APIが返すものと同じ。テスト用）
 *
 * @param value 値
 * @returns JSONを通した形
 */
export const toWire = <T>(value: T): Wire<T> => JSON.parse(JSON.stringify(value)) as Wire<T>;
