/**
 * 録画用のディスクが外れているときに、ルートのディスクへ書かないためのマーカーのファイル。
 *
 * 保存先（全録の録画、変換済み、バックアップ）の直下に`.mirune-storage`を置き、なければ書かない。
 * ここには、worker（確かめる）・coordinator（見張る）・web（画面に出す）が共有する決まりだけを置く。
 *
 * @see docs/design/installer.md §17.2
 * @module
 */

/** マーカーのファイル名 */
export const STORAGE_MARKER_FILE = '.mirune-storage';

/** マーカーを確かめる保存先の種類 */
export const storageMarkerKinds = ['ring', 'archive', 'backup'] as const;
/** マーカーを確かめる保存先の種類 */
export type StorageMarkerKind = (typeof storageMarkerKinds)[number];

/** 画面と通知に出す呼び名 */
export const STORAGE_MARKER_LABELS: Record<StorageMarkerKind, string> = {
  ring: '全録の録画先',
  archive: '変換済みの番組の保存先',
  backup: 'バックアップの保存先',
};

/** マーカーが見つからないあいだに止めているもの（通知の文に出す） */
export const STORAGE_MARKER_STOPPED: Record<StorageMarkerKind, string> = {
  ring: '全録を停止しています',
  archive: '変換と予約録画の保存を停止しています',
  backup: 'バックアップを停止しています',
};

/**
 * `MIRUNE_STORAGE_MARKERS`（カンマ区切り）を読む。空か、ないときは空の配列（どこも確かめない）。
 * 知らない種類は読み飛ばす。重複は除く。
 *
 * @param value 環境変数の値
 * @returns 確かめる種類（`storageMarkerKinds`の順）
 */
export function parseStorageMarkerKinds(value: string | undefined | null): StorageMarkerKind[] {
  if (value === undefined || value === null) return [];
  const kinds = new Set<StorageMarkerKind>();
  for (const part of value.split(',')) {
    const name = part.trim();
    if ((storageMarkerKinds as readonly string[]).includes(name)) {
      kinds.add(name as StorageMarkerKind);
    }
  }
  return storageMarkerKinds.filter((kind) => kinds.has(kind));
}

/**
 * マーカーの中身（`KEY=VALUE`の行）を読む。空行と`#`で始まる行は読み飛ばす。
 *
 * @param content ファイルの中身
 * @returns キーと値の組
 */
export function parseStorageMarkerFile(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

/**
 * マーカーが有効か判定する。`mirune_storage=1`の行があり、`installId`が空でなければ`install_id=<installId>`の行も
 * 一致するとき有効。別のインストールのディスクを差し替えたときも、有効でない扱いにする。
 *
 * @param content マーカーの中身
 * @param installId このインストールのID。未指定か空なら照合しない
 * @returns 有効ならtrue
 */
export function isStorageMarkerValid(content: string, installId: string | undefined): boolean {
  const values = parseStorageMarkerFile(content);
  if (values.mirune_storage !== '1') return false;
  if (installId !== undefined && installId !== '') return values.install_id === installId;
  return true;
}

/** マーカーが見つからない保存先（coordinatorがRedisに書き、webが読む） */
export interface StorageMarkerMissing {
  /** 保存先の種類 */
  kind: StorageMarkerKind;
  /** 見つからなくなったと最初に見た時刻（UNIXミリ秒） */
  since: number;
}

/**
 * ホームのバナーと全録の状態の画面に出す文を作る。
 *
 * @param kinds 見つからない保存先の種類
 * @returns 文
 */
export function storageMarkerMissingText(kinds: StorageMarkerKind[]): string {
  const labels = kinds.map((kind) => STORAGE_MARKER_LABELS[kind]).join('、');
  return `録画用のディスクが見つかりません（${labels}）。ディスクの接続とマウントを確認してください。`;
}
