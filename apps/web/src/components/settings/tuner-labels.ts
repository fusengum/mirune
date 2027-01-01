/**
 * チューナーの用途と、受信できる放送の呼び方（設定「マシンとチューナー」）。
 *
 * @module
 */
import type { SettingsTuner } from '../../lib/settings-recording';

/** チューナーの用途。全録用・予約・視聴用・使用しない */
export type TunerRole = 'timeshift' | 'reserve' | 'unused';

/** 用途の画面での呼び方 */
export const TUNER_ROLE_LABELS: Record<TunerRole, string> = {
  timeshift: '全録用',
  reserve: '予約・視聴用',
  unused: '使用しない',
};

/** 受信できる放送の画面での呼び方 */
export const BAND_LABELS: Record<SettingsTuner['band'], string> = {
  gr: '地デジ',
  bs_cs: 'BS・CS',
  any: '地デジ・BS・CS共用',
};
