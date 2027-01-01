/**
 * 変換の設定のうち、ブラウザ（初期設定ウィザードの手順6）とサーバーが同じものを使う純粋な部分。
 * DBにはつながない。
 *
 * @module
 */
import {
  AUTO_ENCODER_ORDER,
  type EncodeCapacity,
  type EncoderId,
  SOFTWARE_SPEED_FACTOR,
  estimateEncodeCapacity,
  isReadyBackend,
} from '@mirune/shared/domain';
import type { SettingsWorker } from './settings-encoding';

/** ハートビートがこれより古いworkerは止まっているとみなす（ミリ秒） */
const OFFLINE_AFTER_MS = 5 * 60_000;

/**
 * workerが動作中か。ハートビートが`OFFLINE_AFTER_MS`より新しければ動作中とする。
 *
 * @param worker workerの最後のハートビートの時刻
 * @param now 現在の時刻
 * @returns 動作中なら`true`
 */
export function isWorkerAlive(worker: Pick<SettingsWorker, 'lastHeartbeatAt'>, now: Date): boolean {
  return (
    worker.lastHeartbeatAt !== null &&
    now.getTime() - worker.lastHeartbeatAt.getTime() < OFFLINE_AFTER_MS
  );
}

/**
 * 変換の処理能力を見積もる。動作中で、変換のロールを持ち、エンコーダーが使えるworkerだけを数える。
 *
 * @param workersList workerの一覧
 * @param contentHoursPerDay 1日に録る番組の長さ（時間）
 * @param now 現在の時刻
 * @returns 変換の処理能力の見積もり
 */
export function capacityOf(
  workersList: readonly SettingsWorker[],
  contentHoursPerDay: number,
  now: Date,
): EncodeCapacity {
  return estimateEncodeCapacity({
    contentHoursPerDay,
    workers: workersList.map((w) => {
      const alive = isWorkerAlive(w, now);
      const encoder = w.roles.includes('encoder');
      return {
        concurrency: w.concurrency,
        windowStart: w.windowStart,
        windowEnd: w.windowEnd,
        speedFactor:
          w.speedFactor ?? (w.encodeBackend === 'software' ? SOFTWARE_SPEED_FACTOR : null),
        available: alive && encoder && isReadyBackend(w.encodeBackend),
      };
    }),
  });
}

/**
 * このマシンで変換に使えるGPUのエンコーダーを、「自動」で選ぶ順に返す。
 * 検出の結果（`workers.capabilities`）を使い、古いバージョンの行（検出の結果がない）はイメージの種類から決める。
 * ソフトウェアは含めない。
 *
 * @param worker イメージの種類と、検出したエンコーダー
 * @returns 使えるGPUのエンコーダー
 */
export function gpuEncoders(
  worker: Pick<SettingsWorker, 'flavor' | 'availableEncoders'>,
): EncoderId[] {
  const fromFlavor: Record<SettingsWorker['flavor'], EncoderId[]> = {
    nvidia: ['nvenc'],
    intel: ['qsv'],
    amd: ['amf'],
    cpu: [],
  };
  const found = worker.availableEncoders ?? fromFlavor[worker.flavor];
  return AUTO_ENCODER_ORDER.filter((id) => found.includes(id));
}
