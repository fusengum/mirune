/**
 * マシンの画面での呼び方を、sharedから出し直す。
 *
 * 呼び方の実装はsharedにある（通知の本文でも同じ呼び方を使うため）。webの既存の読み込み先を変えないよう、
 * ここから再エクスポートする。
 *
 * @module
 */
export {
  LOCAL_MACHINE_LABEL,
  type LabelledHost,
  type LabelledTuner,
  type LabelledWorker,
  hostLabel,
  tunerLabels,
  normalizeDisplayName,
  workerLabel,
} from '@mirune/shared/domain';
