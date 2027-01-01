/**
 * このマシンのチューナーの受信コマンドと名前の決まり。
 *
 * チューナーの検出（ISDBScanner）が見つけたデバイスから、受信コマンドは
 * `mirune-tune <デバイス> {{{channel_type}}} {{{channel}}}`の形で作る。副作用のない関数のみを持つ。機種の表は持たない。
 *
 * @see docs/design/isdb-scanner.md I2
 * @see docs/design/tuner-command.md
 * @module
 */
import type { TunerBand } from './assign-tuners';

/**
 * チューナーの名前として使える形か判定する（mirakcのチューナー名になるので、英数字と記号のみ）。
 *
 * @param name チューナーの名前
 * @returns 使える形ならtrue
 */
export const isValidTunerName = (name: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(name);

/**
 * 受信コマンドの形。{{{channel}}} を含み、改行とNULを含まないこと。Mustacheの変数はmirakcが埋める。
 * （{{{duration}}} は省いてもよい：mirakcはdurationを渡さない設定でも動く）
 *
 * @param command 受信コマンド
 * @returns 受け付ける形ならtrue
 */
export const isValidTunerCommand = (command: string): boolean =>
  command.trim().length > 0 && command.includes('{{{channel}}}') && !/[\n\r\0]/.test(command);

/**
 * このマシンのチューナーの受信コマンドを作る（検出したデバイスから作る形）。
 *
 * @param device チューナーのデバイスのパス
 * @returns 受信コマンド
 */
export const localTunerCommand = (device: string): string =>
  `mirune-tune ${device} {{{channel_type}}} {{{channel}}}`;

const DETECTED_COMMAND = /^mirune-tune (\S+) \{\{\{channel_type\}\}\} \{\{\{channel\}\}\}$/;
const DETECTED_DEVICE = /^\/dev\/(?:dvb\/adapter\d+\/frontend\d+|[a-z][a-z0-9]*video\d+)$/;

/**
 * 検出したチューナーのデバイスのパスとして受け付ける形（`mirune-tune`の第1引数）か判定する。
 *
 * @param device デバイスのパス
 * @returns 受け付ける形ならtrue
 */
export const isDetectedDevicePath = (device: string): boolean => DETECTED_DEVICE.test(device);

/**
 * BS・CSのアンテナへ給電するチューナーの受信コマンド（`mirune-tune --lnb …`）。検出したチューナーの形のときだけ付け、
 * 手入力のコマンドはそのまま（利用者が自分で指定する）。
 *
 * @param command 受信コマンド
 * @param lnbPower アンテナへ給電するか
 * @returns 給電するときは`--lnb`を付けた受信コマンド。そうでなければ`command`のまま
 */
export const withLnbPower = (command: string, lnbPower: boolean): string =>
  lnbPower && isDetectedTunerCommand(command)
    ? command.replace(/^mirune-tune /, 'mirune-tune --lnb ')
    : command;

/**
 * 検出したチューナーの形（`mirune-tune <デバイス> {{{channel_type}}} {{{channel}}}`）か判定する。デバイスは決まった形のパスのみ。
 *
 * @param command 受信コマンド
 * @returns 検出したチューナーの形ならtrue
 */
export const isDetectedTunerCommand = (command: string): boolean => {
  const device = DETECTED_COMMAND.exec(command)?.[1];
  return device !== undefined && DETECTED_DEVICE.test(device);
};

/**
 * 移行前の受信コマンド（recdvb・recpt1）への戻し。マイグレーション0060が書き換えた型（DVB版のフロントエンド0、
 * PT3・PX-MLT8PE・PX4/PX5の専用ドライバーの番号付きのデバイス）に限る。`$1`が番号
 */
const REVERT_FORMS: readonly { current: RegExp; legacy: (n: string) => string }[] = [
  {
    current:
      /^mirune-tune \/dev\/dvb\/adapter(\d{1,3})\/frontend0 \{\{\{channel_type\}\}\} \{\{\{channel\}\}\}$/,
    legacy: (n) => `recdvb --dev ${n} {{{channel}}} {{{duration}}} -`,
  },
  ...['pt3video', 'pxmlt8video', 'px4video'].map((device) => ({
    current: new RegExp(
      `^mirune-tune /dev/${device}(\\d{1,3}) \\{\\{\\{channel_type\\}\\}\\} \\{\\{\\{channel\\}\\}\\}$`,
    ),
    legacy: (n: string) => `recpt1 --device /dev/${device}${n} {{{channel}}} {{{duration}}} -`,
  })),
];

/**
 * mirune-tuneの形を、移行前の受信コマンド（recdvb・recpt1）に戻す（admin tuner command-revert）。
 * 上の型に当たるものだけ戻し、それ以外（手入力、ほかのデバイス）はnull。
 *
 * @param command 受信コマンド
 * @returns 移行前の受信コマンド。戻せない形ならnull
 */
export function revertTunerCommand(command: string): string | null {
  for (const form of REVERT_FORMS) {
    const n = form.current.exec(command)?.[1];
    if (n !== undefined) return form.legacy(n);
  }
  return null;
}

/**
 * .envのMIRUNE_ALLOW_CUSTOM_TUNER_COMMAND（インストーラーが書く）の値が、手入力を許す指定か判定する。
 * 1 / yes / true / on（大文字小文字は問わない）が許す指定。
 *
 * @param value 環境変数の値
 * @returns 手入力を許す指定ならtrue
 */
export const isCustomCommandEnvFlag = (value: string | undefined): boolean =>
  value !== undefined && ['1', 'yes', 'true', 'on'].includes(value.trim().toLowerCase());

/**
 * Mirakurun・mirakcの`/api/tuners`のtypes（GR、BS、CS）を受信できる放送にする。
 *
 * @param types /api/tuners のtypes
 * @returns 受信できる放送。知らない組み合わせはnull
 */
export function bandFromTypes(types: readonly string[]): TunerBand | null {
  const set = new Set(types.map((t) => t.toUpperCase()));
  const gr = set.has('GR');
  const sat = set.has('BS') || set.has('CS');
  if (gr && sat) return 'any';
  if (gr) return 'gr';
  if (sat) return 'bs_cs';
  return null;
}
