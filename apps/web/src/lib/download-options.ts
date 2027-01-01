/**
 * 番組の詳細・再生画面の「ダウンロード」に出す選択肢（副作用なし）。
 *
 * 実体の番号（番組の実体のID）は、番組表・再生画面が持っているものを使う。
 *
 * @module
 */
import { isRecordingBroadcast } from './media-states';

/** 「ダウンロード」に出す選択肢 */
export interface DownloadOptions {
  /** 変換済みの実体の番号。なければnull */
  converted: number | null;
  /** DR（放送画質）の実体の番号と、いま録画中か。なければnull */
  broadcast: { mediaId: number; recording: boolean } | null;
}

/**
 * 録画が分かれた番組のダウンロードの、録画1つ分（録画ごとの見出しで分ける）。
 *
 * @see docs/design/split-recordings.md §6.5
 */
export interface DownloadGroup {
  /** 一覧の中で録画を見分けるキー */
  key: string;
  /** 「21:00から（14分）」 */
  heading: string;
  /** その録画のダウンロードの選択肢 */
  options: DownloadOptions;
}

/**
 * 番組表の番組の実体の一覧から、選択肢を作る。録画中かは、その実体の状態で決める。
 *
 * @param input 変換済みの実体の番号、DR（放送画質）の実体の番号、番組の実体の一覧（番号と状態）
 * @returns ダウンロードの選択肢
 */
export function downloadOptionsOfGuide(input: {
  convertedMediaId: number | null;
  broadcastMediaId: number | null;
  media: readonly { id: number; status: string }[];
}): DownloadOptions {
  const { broadcastMediaId } = input;
  return {
    converted: input.convertedMediaId,
    broadcast:
      broadcastMediaId === null
        ? null
        : {
            mediaId: broadcastMediaId,
            recording: input.media.some(
              (m) => m.id === broadcastMediaId && isRecordingBroadcast(m.status),
            ),
          },
  };
}

/**
 * ダウンロードできるものがあるか（なければボタンを出さない）。
 *
 * @param options ダウンロードの選択肢
 * @returns 変換済みかDR（放送画質）のどちらかがあれば`true`
 */
export const hasDownloadOptions = (options: DownloadOptions): boolean =>
  options.converted !== null || options.broadcast !== null;
