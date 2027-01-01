/**
 * カードリーダーの確認（初期設定の準備の確認）。
 *
 * Miruneのコンテナからdockerは操作しないので、全録の仕組み（mirakc A）のコンテナに状態ディレクトリ越しに頼む。
 * `check-card-reader`（`id=<乱数>`）を置くと、entrypointが受けて（`deploy/mirakc/card-reader.sh`）確かめ、
 * `card-reader.result`に結果を置く。ここでは、頼んだidと同じ結果が届くのを待って読む。
 * 結果にカードを識別できる値（ATRなど）は入っていない（入れない）。ここでもログにも出さない。
 *
 * 呼び出す側は、setupキューの`check-card-reader`のジョブ（`setup.ts`）。
 *
 * @see docs/design/setup-wizard.md R13
 * @module
 */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SetupTaskResult } from '@mirune/shared/domain';
import type { Deps } from './deps';
import { abortableSleep } from './events';

/** 確認を頼むファイルの名前。状態ディレクトリに置く */
export const CARD_READER_REQUEST = 'check-card-reader';
/** 確認の結果が置かれるファイルの名前。状態ディレクトリに置かれる */
export const CARD_READER_RESULT = 'card-reader.result';

/** {@link checkCardReader}の設定 */
export interface CardReaderCheckOptions {
  /** 結果を読む間隔（ミリ秒）。既定は500 */
  pollMs?: number;
  /** 結果を待つ上限（ミリ秒。既定は45000）。リーダーが見えないときの、pcscdの起動し直しと2回目の確認を含む */
  timeoutMs?: number;
}

/** カードリーダーの確認の結果（setupの`check-card-reader`の結果と同じ形） */
export type CardReaderResult = Extract<SetupTaskResult, { kind: 'check-card-reader' }>;

/**
 * 結果のファイル（`key=value`の行）を読む。
 *
 * @param text - 結果のファイルの内容
 * @param id - 頼んだときのid
 * @returns 確認の結果。頼んだidと違う結果、確認のツールが使えなかった結果、値が不正な結果は`null`
 */
export function parseCardReaderResult(text: string, id: string): CardReaderResult | null {
  const lines = text.split('\n');
  const get = (key: string): string | undefined => {
    const prefix = `${key}=`;
    return lines.find((l) => l.startsWith(prefix))?.slice(prefix.length);
  };
  if (get('id') !== id) return null;
  if (get('tool') !== '1') return null;
  const card = get('card');
  if (card !== 'none' && card !== 'absent' && card !== 'unresponsive' && card !== 'present') {
    return null;
  }
  const readerCount = Number(get('readers'));
  if (!Number.isInteger(readerCount) || readerCount < 0) return null;
  return {
    kind: 'check-card-reader',
    configured: get('configured') === '1',
    readerCount,
    readerNames: lines
      .filter((l) => l.startsWith('reader='))
      .map((l) => l.slice('reader='.length))
      .slice(0, 5),
    card,
  };
}

/**
 * 全録の仕組みにカードリーダーの確認を頼み、結果を待って返す。
 *
 * 要求のファイルを書いてから、同じidの結果が届くまで`pollMs`ごとに読む。結果のファイルは読んだら消す。
 *
 * @param deps - 全録の状態ディレクトリ、現在時刻、中断のシグナル
 * @param options - 読む間隔、待つ上限
 * @returns 確認の結果
 * @throws 状態ディレクトリが未設定のとき、確認のツールが使えなかったとき、中断されたとき、時間内に応答がなかったとき
 */
export async function checkCardReader(
  deps: Pick<Deps, 'mirakcStateDir' | 'now' | 'stopSignal'>,
  options: CardReaderCheckOptions = {},
): Promise<CardReaderResult> {
  const stateDir = deps.mirakcStateDir;
  if (stateDir === undefined) throw new Error('全録の状態ディレクトリが設定されていない');
  const id = randomUUID();
  const resultPath = join(stateDir, CARD_READER_RESULT);
  const pollMs = options.pollMs ?? 500;
  const deadline = deps.now().getTime() + (options.timeoutMs ?? 45_000);
  const signal = deps.stopSignal ?? new AbortController().signal;

  // 前の結果を読み違えないよう、先に消す（idでも見分ける）
  await rm(resultPath, { force: true });
  // 書きかけを読まれないよう、別名で書いてから名前を変える
  const requestPath = join(stateDir, CARD_READER_REQUEST);
  await writeFile(`${requestPath}.${id}.tmp`, `id=${id}\n`);
  await rename(`${requestPath}.${id}.tmp`, requestPath);

  while (!signal.aborted) {
    const text = await readFile(resultPath, 'utf8').catch(() => null);
    if (text !== null) {
      if (!text.includes(`id=${id}\n`)) {
        // ほかの要求の結果。待ち続ける
      } else {
        const parsed = parseCardReaderResult(text, id);
        await rm(resultPath, { force: true });
        if (parsed === null)
          throw new Error('カードリーダーを確かめられなかった（確かめる道具が使えない）');
        return parsed;
      }
    }
    if (deps.now().getTime() >= deadline) break;
    await abortableSleep(pollMs, signal);
  }
  await rm(requestPath, { force: true });
  if (signal.aborted) throw new Error('中断した');
  throw new Error('録画の仕組みが応答しない（起動しているか確認する）');
}
