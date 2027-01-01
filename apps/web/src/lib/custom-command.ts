/**
 * 受信コマンドの手入力の方針を決める。
 *
 * 受信コマンドはmirakcがシェルで実行するので、画面から自由に書けると、画面を開けた人が録画サーバーの中で
 * 任意のコマンドを動かせる。そこで、手動で書いたコマンドは、インストーラー（.envのMIRUNE_ALLOW_CUSTOM_TUNER_COMMAND）か、
 * 管理コマンド（access custom-command-on）で許したときだけ受け付ける。
 *
 * 許していないときでも、検出したチューナーの形（`isDetectedTunerCommand`）のコマンドと、いま保存してあるコマンドは
 * 受け付ける（今の値を表示し、ほかの項目だけを直して保存できるように）。
 *
 * @see docs/design/tuner-command.md
 * @module
 */
import { type Queryable, readSetting } from '@mirune/shared/db';
import { isCustomCommandEnvFlag, isDetectedTunerCommand } from '@mirune/shared/domain';

/** 受信コマンドの手入力の方針（許可の状態） */
export interface CustomCommandPolicy {
  /** 許してある（インストーラーか管理コマンド）。画面から手で入力できる */
  allowed: boolean;
  /** 許した方法。許していなければnull */
  source: 'installer' | 'command' | null;
}

/**
 * 方針を決める（副作用なし）。
 *
 * @param input 許可の状態。`envFlag`はインストーラーの許可、`setting`は管理コマンドの許可
 * @returns 方針
 */
export function decideCustomCommandPolicy(input: {
  envFlag: boolean;
  setting: boolean;
}): CustomCommandPolicy {
  const source = input.envFlag ? 'installer' : input.setting ? 'command' : null;
  return { allowed: source !== null, source };
}

/**
 * 方針を読み直す。
 *
 * @param db DBの接続
 * @param envValue インストーラーの許可の環境変数の値。省略すると`process.env`から読む
 * @returns 方針
 */
export async function loadCustomCommandPolicy(
  db: Queryable,
  envValue: string | undefined = process.env.MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND,
): Promise<CustomCommandPolicy> {
  return decideCustomCommandPolicy({
    envFlag: isCustomCommandEnvFlag(envValue),
    setting: await readSetting(db, 'tuner.custom_command'),
  });
}

/**
 * 保存する受信コマンドを検査する。手入力を許してあるときは何でもよい（形は別に検査する）。できないときは、
 * 検出したチューナーの形か、いま保存してあるコマンドと同じものだけを受け付ける。
 *
 * @param policy 方針（`allowed`のみ使う）
 * @param commands 保存しようとするチューナーの名前とコマンド。コマンドがnullのものは検査しない
 * @param existing いま保存してある、チューナーの名前からコマンドへの対応
 * @returns 受け付けないコマンドのチューナーの名前
 */
export function commandsNotAllowed(
  policy: Pick<CustomCommandPolicy, 'allowed'>,
  commands: readonly { name: string; command: string | null }[],
  existing: ReadonlyMap<string, string | null>,
): string[] {
  if (policy.allowed) return [];
  return commands
    .filter(
      (t) =>
        t.command !== null &&
        !isDetectedTunerCommand(t.command) &&
        existing.get(t.name) !== t.command,
    )
    .map((t) => t.name);
}
