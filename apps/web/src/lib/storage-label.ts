/**
 * 保存先の画面での呼び方。
 *
 * DBの`storages.name`（`ring-<マシン名>`など）は内部の名前で、「ring」は画面に出さない言葉である。利用者が名前を付けていればそれ、なければ
 * 種類（全録の録画先／変換済みの保存先）と、ディレクトリ（パスの末尾）で表す。
 *
 * @see docs/design/ui-wording.md §3
 * @module
 */
import type { StoreMode } from '@mirune/shared/domain';

/** 画面での呼び方を決める保存先 */
export interface LabelledStorage {
  id: number;
  kind: 'ring' | 'archive';
  path: string;
  /** 利用者が付けた名前。あればこれを呼び方にする（空白のみなら付けていないのと同じ） */
  displayName?: string | null;
}

/** 保存先の種類ごとの、画面に出す名前 */
export const STORAGE_KIND_LABELS = {
  ring: '全録の録画先',
  archive: '変換済みの保存先',
} as const;

/** DR（放送画質）のまま残すときの、保存先の種類ごとの名前（docs/design/dr-store.md §8） */
export const STORAGE_KIND_LABELS_DR = {
  ring: '全録の録画先',
  archive: '残す番組の保存先',
} as const;

/**
 * 番組の残し方に合わせた、保存先の種類ごとの名前を選ぶ。
 *
 * @param mode 番組の残し方。省けば変換して残す
 * @returns 種類 → 名前
 */
export const storageKindLabels = (
  mode: StoreMode = 'convert',
): Readonly<Record<'ring' | 'archive', string>> =>
  mode === 'dr' ? STORAGE_KIND_LABELS_DR : STORAGE_KIND_LABELS;

/** パスの末尾のうち、内部用語（ring、archive、mirune、srv、dataなど）だけのものはディレクトリの名前にしない */
const INTERNAL_TAIL = /^(ring|archive|mirune|srv|data|var|lib|mnt|media|storage|disk)s?$/i;

/**
 * パスの末尾から、ディレクトリの名前を取り出す
 *
 * @param path 保存先のパス
 * @returns 末尾の名前。空、または内部用語のみならnull
 */
export function storageLocation(path: string): string | null {
  const parts = path.split('/').filter((part) => part !== '');
  const tail = parts.at(-1);
  if (tail === undefined || INTERNAL_TAIL.test(tail)) return null;
  return tail;
}

/**
 * 保存先 → 画面に出す名前。同じ種類が1つなら種類のみ（「全録の録画先」）。
 * 複数なら「全録の録画先（hdd0）」のように末尾で分け、末尾が内部用語なら「全録の録画先2」と番号で分ける
 *
 * @param storages 保存先の一覧
 * @param mode 番組の残し方（DR（放送画質）のまま残すときは「残す番組の保存先」と呼ぶ）。省けば変換して残す
 * @returns 保存先のid → 画面に出す名前
 */
export function storageLabels(
  storages: readonly LabelledStorage[],
  mode: StoreMode = 'convert',
): Map<number, string> {
  const kindLabels = storageKindLabels(mode);
  const labels = new Map<number, string>();
  for (const kind of ['ring', 'archive'] as const) {
    const group = storages.filter((s) => s.kind === kind);
    group.forEach((storage, index) => {
      const given = storage.displayName?.trim() ?? '';
      if (given !== '') {
        labels.set(storage.id, given);
        return;
      }
      const base = kindLabels[kind];
      if (group.length === 1) {
        labels.set(storage.id, base);
        return;
      }
      const location = storageLocation(storage.path);
      labels.set(storage.id, location === null ? `${base}${index + 1}` : `${base}（${location}）`);
    });
  }
  return labels;
}

/**
 * 全録する局の録画先の要約（保存先の画面の補足）。「現在は2局とも「全録の録画先」です。」
 * 録画先ごとに局を数え、録画先を決めていない局は「未設定」と言う。
 *
 * @param channels 局の一覧
 * @param labels {@link storageLabels}の結果
 * @returns 要約の文。全録する局がなければnull
 */
export function ringPlacementText(
  channels: readonly { timeshiftEnabled: boolean; ringStorageId: number | null }[],
  labels: ReadonlyMap<number, string>,
): string | null {
  const counts = new Map<string, number>();
  for (const c of channels) {
    if (!c.timeshiftEnabled) continue;
    const name = c.ringStorageId === null ? '未設定' : (labels.get(c.ringStorageId) ?? '未設定');
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const entries = [...counts];
  if (entries.length === 0) return null;
  if (entries.length === 1) {
    const [name, count] = entries[0] ?? ['', 0];
    return count === 1 ? `現在は「${name}」です。` : `現在は${count}局とも「${name}」です。`;
  }
  return `現在は${entries.map(([name, count]) => `「${name}」に${count}局`).join('、')}です。`;
}
