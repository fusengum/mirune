/**
 * 初期設定ウィザードを出すかどうかの判定と、その状態の読み書き。
 *
 * 判定はsharedの`decideSetupGate`で行う。管理コマンドで全録を始めた環境（完了のマーカーがない）は、最初に見たときにマーカーを付ける。
 * DBの`settings`（`setup.wizard`）と`channels`を読み書きする。
 *
 * @see docs/design/setup-wizard.md
 * @module
 */
import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { type Database, channels, readSetting, writeSetting } from '@mirune/shared/db';
import {
  type SetupGate,
  type SetupState,
  assumeSetupFromExisting,
  decideSetupGate,
  parseSetupState,
} from '@mirune/shared/domain';
import { getDb } from './db';

/**
 * ウィザードの状態を読む
 *
 * @param db DB
 * @returns 保存されている状態（なければ初期値）
 */
export async function readSetupState(db: Database): Promise<SetupState> {
  return parseSetupState(await readSetting(db, 'setup.wizard'));
}

/**
 * ウィザードの状態を保存する
 *
 * @param db DB
 * @param state 保存する状態
 */
export async function writeSetupState(db: Database, state: SetupState): Promise<void> {
  await writeSetting(db, 'setup.wizard', state);
}

/**
 * 全録している局があるか（完了のマーカーのない設定済みの環境の判定）
 *
 * @param db DB
 * @returns 全録する局が1つ以上あれば`true`
 */
export async function hasTimeshiftChannels(db: Database): Promise<boolean> {
  const [row] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true))
    .limit(1);
  return row !== undefined;
}

/**
 * ウィザードを出すかどうか。設定済みの環境なら完了のマーカーを付けてdoneを返す
 *
 * @param db DB
 * @param now 現在時刻（完了のマーカーに書く）
 * @returns 判定の結果（`assume_done`は含まない）
 */
export async function loadSetupGate(
  db: Database,
  now: Date = new Date(),
): Promise<Exclude<SetupGate, { kind: 'assume_done' }>> {
  const state = await readSetupState(db);
  // 完了済みなら局の表は見ない（ふつうの画面の表示のたびに呼ばれる）
  if (state.status === 'completed' || state.completedAt !== null) return { kind: 'done' };
  const gate = decideSetupGate({ state, hasTimeshiftChannels: await hasTimeshiftChannels(db) });
  if (gate.kind === 'assume_done') {
    await writeSetupState(db, assumeSetupFromExisting(state, now));
    return { kind: 'done' };
  }
  return gate;
}

/**
 * 初期設定のための書き換えのAPIの先頭で呼ぶ。初期設定が完了していれば409の応答を返す（呼び出し側はそのまま返す）。
 * 完了後は台数の検証と反映を通る設定画面のAPI（/api/settings/machines/*）を使う。
 * 画面用のキャッシュ（{@link requireSetupDone}）と違い、毎回読む（完了の直後から確実に断つため）。
 *
 * @see docs/design/settings.md §10.6
 * @param db DB
 * @returns 完了していれば409の`Response`（呼び出し側はそのまま返す）。進行中なら`null`
 */
export async function requireSetupInProgress(db: Database): Promise<Response | null> {
  const gate = await loadSetupGate(db);
  return gate.kind === 'done'
    ? Response.json(
        { error: 'setup_completed' },
        { status: 409, headers: { 'cache-control': 'no-store' } },
      )
    : null;
}

/** 判定の結果をキャッシュする時間（ミリ秒）。断片ごとにDBへ行かないため。完了したあとは変わらないので長めにする */
const DONE_CACHE_MS = 60_000;
let doneUntil = 0;

/**
 * ふつうの画面の先頭で呼ぶ。初期設定が終わっていなければ /setup へ移す。
 *
 * @throws 移すときは、`redirect`がNext.jsの例外を投げる
 */
export async function requireSetupDone(): Promise<void> {
  if (Date.now() < doneUntil) return;
  const gate = await loadSetupGate(getDb());
  if (gate.kind === 'done') {
    doneUntil = Date.now() + DONE_CACHE_MS;
    return;
  }
  redirect('/setup');
}

/** テストと、完了のあとの画面の切り替えで、キャッシュを捨てる */
export function resetSetupGateCache(): void {
  doneUntil = 0;
}

/** /setup を出すか。初期設定の途中なら誰にでもウィザード（ログインも管理者もない）、完了済みなら設定画面へ */
export type SetupView = 'wizard' | 'redirect_settings';

/**
 * /setup の表示を決める
 *
 * @param input 判定の入力
 * @param input.gate {@link loadSetupGate}の結果
 * @returns 完了済みなら`redirect_settings`、それ以外は`wizard`
 */
export function decideSetupView(input: {
  gate: Exclude<SetupGate, { kind: 'assume_done' }>;
}): SetupView {
  return input.gate.kind === 'done' ? 'redirect_settings' : 'wizard';
}
