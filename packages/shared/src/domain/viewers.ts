/**
 * ユーザーの決まり。名前の検査、PINの形、ユーザーの指し方など。副作用のない部品のみを持つ。
 *
 * @see docs/design/users.md
 * @module
 */
import { type UserRole, type ViewerColor, userRoles, viewerColors } from '../db/schema/enums';

export { userRoles, viewerColors };
export type { UserRole, ViewerColor };

/** ユーザーの人数の上限（選ぶ画面がPCで1段、スマホで3段に収まる数） */
export const MAX_VIEWERS = 8;
/** ユーザーの名前の最大の長さ（文字数） */
export const VIEWER_NAME_MAX_LENGTH = 12;

/**
 * 名前を比べるキーを作る。大文字と小文字、全角と半角は同じ名前として扱う（NFKC）。
 *
 * @param name 名前
 * @returns 比べるキー
 */
export const viewerNameKey = (name: string): string => name.normalize('NFKC').trim().toLowerCase();

/** 名前の問題の種類。空（empty）、長すぎる（too_long）、ほかの人と重なる（duplicate） */
export type ViewerNameProblem = 'empty' | 'too_long' | 'duplicate';

/**
 * 名前を検査する（前後の空白を取った1〜12文字、ほかの人と重ならない）。
 *
 * @param name 検査する名前
 * @param others ほかの人の名前
 * @returns 問題の種類。問題がなければnull
 */
export function viewerNameProblem(
  name: string,
  others: readonly string[],
): ViewerNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === '') return 'empty';
  if (Array.from(trimmed).length > VIEWER_NAME_MAX_LENGTH) return 'too_long';
  const key = viewerNameKey(trimmed);
  return others.some((other) => viewerNameKey(other) === key) ? 'duplicate' : null;
}

/**
 * 値がユーザーの種類（管理者・標準ユーザー）か判定する。
 *
 * @param value 判定する値
 * @returns ユーザーの種類ならtrue
 */
export const isUserRole = (value: unknown): value is UserRole =>
  typeof value === 'string' && (userRoles as readonly string[]).includes(value);

/**
 * 値がPINの形（4桁の数字）か判定する。
 *
 * @param value 判定する値
 * @returns PINの形ならtrue
 */
export const isViewerPin = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}$/.test(value);

/**
 * 値がユーザーの色か判定する。
 *
 * @param value 判定する値
 * @returns ユーザーの色ならtrue
 */
export const isViewerColor = (value: unknown): value is ViewerColor =>
  typeof value === 'string' && (viewerColors as readonly string[]).includes(value);

/**
 * 管理コマンドと画面でユーザーを指す。名前（NFKCで比べる）か、一覧の番号（1から）で指す。
 *
 * @param viewers ユーザーの一覧
 * @param query 名前か、一覧の番号
 * @returns 該当するユーザー。なければnull
 */
export function findViewer<T extends { displayName: string }>(
  viewers: readonly T[],
  query: string,
): T | null {
  const text = query.trim();
  if (/^\d+$/.test(text)) {
    const byIndex = viewers[Number(text) - 1];
    if (byIndex !== undefined) return byIndex;
  }
  const key = viewerNameKey(text);
  return viewers.find((viewer) => viewerNameKey(viewer.displayName) === key) ?? null;
}
