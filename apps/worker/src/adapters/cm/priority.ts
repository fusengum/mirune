/**
 * 外部コマンドを低い優先度で動かす形に包む。
 *
 * CMのツールは変換・視聴の邪魔をしないよう、低い優先度で動かす。
 * 番組ごとの検出（background）はLinuxで`ionice -c3 nice -n 19 <ツール>`にする。利用者が画面で待つロゴ作り
 * （interactive。解析・確かめ）は`ionice -c2 -n7 nice -n 10`にし、変換・視聴（nice 0）よりは下、動いている
 * 番組ごとの検出よりは上にする（検出が動いていてもロゴ作りが先に進む）。ioniceかniceが見つからない（macOSの開発機など）ときは、
 * 見つかった方だけを付け、どちらもなければそのまま動かす。
 * 呼び出す外部コマンドはionice（Linuxのみ）とnice。
 *
 * @see docs/design/cm-detection.md §1
 * @see docs/design/cm-detection.md §4.7
 * @module
 */

import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * workerを止めるとき（更新の入れ替えなど）に、CMのツールへSIGTERMを送ってから、終わらなければSIGKILLにするまでの間（ミリ秒）。
 * CMの解析は途中で止めても最初からやり直せば済み、ツールの出力は作業領域にしか書かないので、変換（KILL_GRACE_MS、10秒）より
 * 短くする。Dockerがコンテナを止める猶予（既定10秒）のうちに、ジョブを待ちに戻せるように
 */
export const CM_KILL_GRACE_MS = 2_000;

/**
 * PATHの各ディレクトリから、実行できるファイルを探す。
 *
 * @param name コマンドの名前
 * @param path PATHの値。未設定なら探さない
 * @returns 最初に見つかったファイルのパス。なければnull
 */
function findOnPath(name: string, path: string | undefined): string | null {
  for (const dir of (path ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 次のディレクトリ
    }
  }
  return null;
}

/** 低い優先度で動かすためのコマンド */
export interface LowPriorityTools {
  /** ioniceのパス。なければnull（Linux以外は探さない） */
  ionice: string | null;
  /** niceのパス。なければnull */
  nice: string | null;
  /** 既定はbackground（番組ごとの検出）。interactiveはロゴ作り */
  level?: 'background' | 'interactive';
}

/**
 * PATHからioniceとniceを探す（ioniceはLinuxだけで使う）
 *
 * @param env 環境変数。省略すると`process.env`
 * @param platform OS。省略すると`process.platform`
 * @returns 見つかったコマンド
 */
export function findLowPriorityTools(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): LowPriorityTools {
  return {
    ionice: platform === 'linux' ? findOnPath('ionice', env.PATH) : null,
    nice: findOnPath('nice', env.PATH),
  };
}

/**
 * コマンドの呼び出しを、低い優先度で動かす形に包む
 *
 * @param tools ioniceとnice、優先度の水準
 * @param command 動かすコマンド
 * @param args コマンドの引数
 * @returns 包んだあとのコマンドと引数
 */
export function lowPriority(
  tools: LowPriorityTools,
  command: string,
  args: readonly string[],
): { command: string; args: string[] } {
  const chain: string[] = [];
  const interactive = tools.level === 'interactive';
  if (tools.ionice !== null) chain.push(tools.ionice, ...(interactive ? ['-c2', '-n7'] : ['-c3']));
  if (tools.nice !== null) chain.push(tools.nice, '-n', interactive ? '10' : '19');
  chain.push(command, ...args);
  const [first, ...rest] = chain;
  return { command: first ?? command, args: rest };
}
