/**
 * 設定と番組情報（DB）のバックアップの名前と、世代の整理の判定。
 *
 * 副作用のない関数だけ。ファイルの列挙と削除はworkerのアダプタが行い、ここで決めた「残す／消す」に従う。
 * 名前には日時（日本時間）以外を入れない（利用者の名前、局、番組名などを入れない）。
 *
 * @see docs/design/download-backup.md §2
 * @module
 */

import { format } from 'date-fns';
import { inJst, jstAt } from './jst';

const DAY_MS = 86_400_000;

/**
 * バックアップの種類。
 *
 * regular：定期または管理コマンドで取ったもの。before_restore：戻す直前の状態を控えたもの。
 * before_reset：初期化の直前に取ったもの（docs/design/reset.md）。この2つは世代の整理が別枠（種類ごとに数える）。
 */
export type BackupKind = 'regular' | 'before_restore' | 'before_reset';

const REGULAR = /^mirune-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.dump$/;
const BEFORE_RESTORE = /^mirune-before-restore-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.dump$/;
const BEFORE_RESET = /^mirune-before-reset-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.dump$/;

/** ファイル名から読んだバックアップの情報 */
export interface ParsedBackupName {
  kind: BackupKind;
  /** 取った時刻 */
  at: Date;
}

/**
 * ファイル名の日時の部分を、時刻に直す。
 *
 * @param parts 正規表現の結果。1番目以降が年・月・日・時・分・秒
 * @returns 時刻。存在しない日時ならnull
 */
function fromStamp(parts: RegExpExecArray): Date | null {
  const [y, mo, d, h, mi, s] = parts.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const at = jstAt(y, mo, d, h, mi, s);
  // 2月30日のような存在しない日付は、繰り上がるので弾く
  const back = inJst(at);
  if (back.getMonth() !== mo - 1 || back.getDate() !== d) return null;
  return at;
}

/**
 * バックアップのファイル名を読む。
 *
 * @param name ファイル名
 * @returns 種類と取った時刻。この形でない名前（ほかのファイル、`.partial`）はnull
 */
export function parseBackupName(name: string): ParsedBackupName | null {
  const regular = REGULAR.exec(name);
  if (regular !== null) {
    const at = fromStamp(regular);
    return at === null ? null : { kind: 'regular', at };
  }
  const before = BEFORE_RESTORE.exec(name);
  if (before !== null) {
    const at = fromStamp(before);
    return at === null ? null : { kind: 'before_restore', at };
  }
  const reset = BEFORE_RESET.exec(name);
  if (reset !== null) {
    const at = fromStamp(reset);
    return at === null ? null : { kind: 'before_reset', at };
  }
  return null;
}

/**
 * 取った時刻（日本時間）からファイル名を作る。
 *
 * @param at 取った時刻
 * @param kind バックアップの種類
 * @returns ファイル名（例：`mirune-20260101-030000.dump`）
 */
export function backupFileName(at: Date, kind: BackupKind = 'regular'): string {
  const stamp = format(inJst(at), 'yyyyMMdd-HHmmss');
  if (kind === 'before_restore') return `mirune-before-restore-${stamp}.dump`;
  if (kind === 'before_reset') return `mirune-before-reset-${stamp}.dump`;
  return `mirune-${stamp}.dump`;
}

/**
 * 書きかけのファイルの名前。完成したら正式な名前にrenameする。
 *
 * @param finalName 完成後のファイル名
 * @returns 書きかけのファイル名
 */
export const backupPartialName = (finalName: string): string => `${finalName}.partial`;

/** 書きかけが、この時間（ミリ秒）より古ければ、途中で落ちたとみなして片づける */
export const STALE_PARTIAL_MS = 6 * 3_600_000;

/**
 * 書きかけのバックアップのファイル名か。
 *
 * @param name ファイル名
 * @returns 書きかけならtrue
 */
export function isBackupPartialName(name: string): boolean {
  return name.endsWith('.partial') && parseBackupName(name.slice(0, -'.partial'.length)) !== null;
}

/**
 * 日本時間の日の番号。
 *
 * @param at 時刻
 * @returns 1970-01-01から数えた日数
 */
const jstDay = (at: Date): number => {
  const j = inJst(at);
  return Math.floor(Date.UTC(j.getFullYear(), j.getMonth(), j.getDate()) / DAY_MS);
};

/**
 * 月曜始まりの週の番号。1970-01-01は木曜。
 *
 * @param at 時刻
 * @returns その週の月曜の日の番号
 */
const jstWeek = (at: Date): number => {
  const day = jstDay(at);
  const weekday = (((day + 3) % 7) + 7) % 7; // 月曜 = 0
  return day - weekday;
};

/** 世代の整理の入力になるファイル */
export interface RotationInput {
  /** ファイル名 */
  name: string;
}

/** 世代の整理の設定 */
export interface RotationOptions {
  /** 日ごとに残す世代（バックアップのある日のうち新しい方から。その日の最後の1本） */
  daily: number;
  /** 週ごとに残す世代（今週より前の週のうち新しい方から。その週の最後の1本） */
  weekly: number;
  /** 戻す直前に控えたものを残す本数 */
  beforeRestore?: number;
  /** 初期化の直前に取ったものを残す本数（既定3） */
  beforeReset?: number;
}

/** 世代の整理の結果 */
export interface RotationPlan {
  /** 残すファイル名 */
  keep: string[];
  /** 消す。この形の名前のファイルのみ（ほかのファイルは入力に含めても、ここには入らない） */
  remove: string[];
}

/**
 * 世代の整理。バックアップの名前の一覧から、残すものと消すものを決める。
 *
 *  - 日ごと：バックアップのある日を新しい方からdaily日。各日の最後の1本
 *  - 週ごと：今週（月曜始まり、日本時間）より前の週を新しい方からweekly週。各週の最後の1本
 *  - どちらにも当たらないものを消す。一番新しい1本は、設定がどうであれ必ず残す
 *  - 戻す直前に控えたもの（before_restore）と初期化の直前に取ったもの（before_reset）は別枠で、
 *    それぞれ新しい方からbeforeRestore本・beforeReset本（既定3）
 * 名前が形に合わないもの（ほかのファイル、書きかけ）は判定に入れない。
 *
 * @param files 名前を調べるファイル
 * @param now 現在時刻（今週の判定に使う）
 * @param options 残す世代の数
 * @returns 残すファイル名と消すファイル名
 */
export function planBackupRotation(
  files: readonly RotationInput[],
  now: Date,
  options: RotationOptions,
): RotationPlan {
  const regular: { name: string; at: Date }[] = [];
  const before: { name: string; at: Date }[] = [];
  const beforeReset: { name: string; at: Date }[] = [];
  for (const file of files) {
    const parsed = parseBackupName(file.name);
    if (parsed === null) continue;
    const list =
      parsed.kind === 'regular' ? regular : parsed.kind === 'before_restore' ? before : beforeReset;
    list.push({ name: file.name, at: parsed.at });
  }
  const newestFirst = (a: { at: Date; name: string }, b: { at: Date; name: string }) =>
    b.at.getTime() - a.at.getTime() || (a.name < b.name ? 1 : -1);
  regular.sort(newestFirst);
  before.sort(newestFirst);
  beforeReset.sort(newestFirst);

  const keep = new Set<string>();

  const newest = regular[0];
  if (newest !== undefined) keep.add(newest.name);

  // 日ごと：各日の最後（並びは新しい順なので、その日の最初に出会ったもの）
  const dayLast = new Map<number, string>();
  for (const file of regular) {
    const day = jstDay(file.at);
    if (!dayLast.has(day)) dayLast.set(day, file.name);
  }
  [...dayLast.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, Math.max(0, options.daily))
    .forEach(([, name]) => keep.add(name));

  // 週ごと：今週より前の週の、各週の最後
  const thisWeek = jstWeek(now);
  const weekLast = new Map<number, string>();
  for (const file of regular) {
    const week = jstWeek(file.at);
    if (week >= thisWeek) continue;
    if (!weekLast.has(week)) weekLast.set(week, file.name);
  }
  [...weekLast.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, Math.max(0, options.weekly))
    .forEach(([, name]) => keep.add(name));

  before.slice(0, Math.max(0, options.beforeRestore ?? 3)).forEach((f) => keep.add(f.name));
  beforeReset.slice(0, Math.max(0, options.beforeReset ?? 3)).forEach((f) => keep.add(f.name));

  const all = [...regular, ...before, ...beforeReset];
  return {
    keep: all.filter((f) => keep.has(f.name)).map((f) => f.name),
    remove: all.filter((f) => !keep.has(f.name)).map((f) => f.name),
  };
}

/**
 * 直近のバックアップが古すぎるか。起動時の追いつきの判定に使う。
 *
 * @param latest 直近のバックアップを取った時刻。1本もなければnull
 * @param now 現在時刻
 * @param maxAgeMs 古いとみなす経過時間（ミリ秒）。既定は26時間
 * @returns 古すぎる、またはバックアップが1本もなければtrue
 */
export function isBackupStale(latest: Date | null, now: Date, maxAgeMs = 26 * 3_600_000): boolean {
  return latest === null || now.getTime() - latest.getTime() > maxAgeMs;
}

/**
 * `backup restore`の引数に使える名前か。ディレクトリの外を指せない形に絞る。
 *
 * @param name 引数の名前
 * @returns 使える名前ならtrue
 */
export const isBackupName = (name: string): boolean => parseBackupName(name) !== null;
