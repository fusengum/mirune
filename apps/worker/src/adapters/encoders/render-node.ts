/**
 * IntelとAMDのGPUで使うレンダーノード（`/dev/dri/renderD*`）を探す。
 *
 * 外部コマンドは呼び出さず、`/dev/dri`のファイルを読む。
 *
 * @see docs/design/encoders.md §4.1
 * @module
 */
import { existsSync, readdirSync } from 'node:fs';

const DRI_DIR = '/dev/dri';

/** {@link findRenderNode}が使うファイルシステムの操作（試験で差し替える） */
export interface RenderNodeDeps {
  /** パスが存在するか */
  exists: (path: string) => boolean;
  /** /dev/driの中のファイル名 */
  list: () => string[];
}

const defaultDeps: RenderNodeDeps = {
  exists: existsSync,
  list: () => {
    try {
      return readdirSync(DRI_DIR);
    } catch {
      return [];
    }
  },
};

/**
 * IntelとAMDのGPUで使うレンダーノード。インストーラーが書いた`MIRUNE_RENDER_NODE`（GPUが複数あるマシン）があればそれ、
 * なければ`/dev/dri/renderD*`の最初。なければnull（このマシンにはVA-APIのGPUがない）。
 * shortcut: 実機で未確認、QSVEncC・VCEEncCの`--device`にはノードを渡さない（番号か名前かが未確認）。
 * GPUが複数あるマシンで変換が別のGPUに行くときは、--deviceに渡す形を実機で確かめて足す
 *
 * @param configured 環境変数`MIRUNE_RENDER_NODE`の値。省略すると環境変数から読む
 * @param deps ファイルシステムの操作。省略すると実際のファイルシステム
 * @returns レンダーノードのパス。なければnull
 */
export function findRenderNode(
  configured: string | undefined = process.env.MIRUNE_RENDER_NODE,
  deps: RenderNodeDeps = defaultDeps,
): string | null {
  if (configured !== undefined && configured !== '' && deps.exists(configured)) return configured;
  const node = deps
    .list()
    .filter((name) => /^renderD\d+$/.test(name))
    .sort()[0];
  return node === undefined ? null : `${DRI_DIR}/${node}`;
}
