/**
 * 初期設定ウィザードの部品が共通で使う、APIの呼び出しと作業（tasks）の読み直し。
 *
 * @see docs/design/setup-wizard.md §3
 * @module
 */
'use client';

import { useEffect, useState } from 'react';
import type { SetupTaskView } from '@mirune/shared/domain';

/** `callApi`の結果 */
export interface ApiResult<T = Record<string, unknown>> {
  /** HTTPのステータス */
  status: number;
  /** ステータスが2xxか */
  ok: boolean;
  /** 応答のJSON。本文がJSONでなければnull */
  body: (T & { error?: string; issues?: string[] }) | null;
}

/**
 * JSONのAPIを呼ぶ。通信に失敗したときは例外になり、本文がJSONでなければbodyがnullになる。
 *
 * @param method - HTTPのメソッド
 * @param url - 呼び出すパス
 * @param body - 送るJSON（省けば本文なし）
 * @returns ステータスと本文
 */
export async function callApi<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  const response = await fetch(url, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const parsed = (await response.json().catch(() => null)) as ApiResult<T>['body'];
  return { status: response.status, ok: response.ok, body: parsed };
}

/**
 * 作業が終わった（成功か失敗）か。
 *
 * @param task - 作業の行
 * @returns 終わっていればtrue
 */
export const isTaskFinished = (task: SetupTaskView): boolean =>
  task.status === 'done' || task.status === 'failed';

/**
 * 作業の行を数秒ごとに読み、終わるまで続ける。taskIdがnullならnull。
 * 読んだ値は作業の番号ごとに持つので、番号が変わると最初の値（initialが同じ番号ならそれ）から始まる
 *
 * @param taskId - 読む作業の番号
 * @param initial - 最初の値（サーバーが描画したもの）
 * @param options - 読む間隔（intervalMs、省けば3000ms）と、終わったときに呼ぶ関数（onFinished）
 * @param options.intervalMs - 読む間隔（ミリ秒）
 * @param options.onFinished - 作業が終わったときに呼ぶ関数
 * @returns 作業の最新の行
 */
export function useSetupTask(
  taskId: number | null,
  initial: SetupTaskView | null,
  options: { intervalMs?: number; onFinished?: (task: SetupTaskView) => void } = {},
): SetupTaskView | null {
  const [fetched, setFetched] = useState<Map<number, SetupTaskView>>(() => new Map());
  const interval = options.intervalMs ?? 3000;
  const { onFinished } = options;
  const current =
    taskId === null ? null : (fetched.get(taskId) ?? (initial?.id === taskId ? initial : null));
  const finished = current !== null && isTaskFinished(current);

  useEffect(() => {
    if (taskId === null || finished) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const result = await callApi<SetupTaskView>('GET', `/api/setup/tasks/${taskId}`).catch(
        () => null,
      );
      if (stopped) return;
      const next = result?.ok === true ? result.body : null;
      if (next !== null) {
        setFetched((prev) => new Map(prev).set(taskId, next));
        if (isTaskFinished(next)) {
          onFinished?.(next);
          return;
        }
      }
      timer = setTimeout(() => void tick(), interval);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // onFinishedは呼び出し側の描画ごとに変わるので依存に入れない（終わったときの最新のものを使う必要はない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, interval, finished]);

  return current;
}

/**
 * 作業が待機中か実行中か。
 *
 * @param task - 作業の行（nullならfalse）
 * @returns 動いていればtrue
 */
export const isTaskActive = (task: SetupTaskView | null): boolean =>
  task !== null && (task.status === 'queued' || task.status === 'running');
