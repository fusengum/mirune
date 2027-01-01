/**
 * 変換が残した録画データの片づけ。このマシンの作業領域だけを見る（ファイルを消せるのは持ち主のマシンだけ）。
 * 起動のすぐあとと、1分ごとに行う。キューは使わず、encoderのロールが起動時に開始する。
 *
 * @see docs/design/cm-detection.md §4.22
 * @module
 */
import type { Logger } from 'pino';
import { type CmSourceStore, sweepCmSources } from '../../jobs/cm/shared-source';

/** 片づけを行う間隔（ミリ秒） */
export const CM_SOURCE_SWEEP_MS = 60_000;

/**
 * 録画データの片づけを始める。
 *
 * @param options - 片づけの設定。`running`はこのマシンでいま調べている行のID、`intervalMs`は間隔（ミリ秒。既定は{@link CM_SOURCE_SWEEP_MS}）
 * @returns 片づけを止める`close`
 */
export function startCmSourceSweeper(options: {
  store: CmSourceStore;
  /** このマシンでいま調べている行（その作業領域は消さない） */
  running: () => ReadonlySet<number>;
  log: Logger;
  intervalMs?: number;
}): { close: () => void } {
  let sweeping = false;
  const sweep = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await sweepCmSources(options.store, options.running());
    } catch (error) {
      options.log.warn(
        { err: error },
        'CMの位置を調べるために残した録画データを片づけられなかった',
      );
    } finally {
      sweeping = false;
    }
  };
  void sweep();
  const timer = setInterval(() => {
    void sweep();
  }, options.intervalMs ?? CM_SOURCE_SWEEP_MS);
  return {
    close: () => {
      clearInterval(timer);
    },
  };
}
