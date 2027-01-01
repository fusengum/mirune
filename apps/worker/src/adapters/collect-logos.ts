/**
 * `mirakc-arib collect-logos`のアダプタ。
 *
 * 呼び出す外部コマンド：`mirakc-arib collect-logos`。
 * 標準入力に放送TSを流すと、CDT（地デジ）のロゴを1行1件のJSONで標準出力に出す。
 * ライブの入力では終わらないので、呼び出し側のシグナル（onLogoがtrue）か時間切れで止める。
 * 出力は {"type":0..5,"id":logo_id,"version":N,"data":"data:image/png;base64,...","nid":network_id}。
 * 同じロゴは周回のたびに出し直すので、重複を除くのは呼び出し側。
 *
 * @module
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import { LOGO_TYPES, readPngSize } from '@mirune/shared/domain';

/** collect-logosが出した1件のロゴ */
export interface CollectedLogo {
  networkId: number;
  logoId: number;
  /** ARIB STD-B21のlogo_type（0〜5） */
  type: number;
  version: number;
  /** パレット付きのPNG（そのまま描ける） */
  png: Buffer;
}

const DATA_URL_PREFIX = 'data:image/png;base64,';

const lineSchema = z.object({
  type: z.number().int(),
  id: z.number().int().nonnegative(),
  version: z.number().int().nonnegative(),
  data: z.string(),
  nid: z.number().int().nonnegative(),
});

/**
 * collect-logosの出力の1行を読む
 *
 * @param line 標準出力の1行
 * @returns ロゴ。ロゴでない行、形の違う行、PNGでない中身はnull（読み捨てる）
 */
export function parseLogoLine(line: string): CollectedLogo | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const parsed = lineSchema.safeParse(json);
  if (!parsed.success) return null;
  const { type, id, version, data, nid } = parsed.data;
  if (!(LOGO_TYPES as readonly number[]).includes(type) || !data.startsWith(DATA_URL_PREFIX)) {
    return null;
  }
  const png = Buffer.from(data.slice(DATA_URL_PREFIX.length), 'base64');
  if (readPngSize(png) === null) return null;
  return { networkId: nid, logoId: id, type, version, png };
}

/** collect-logosを止めた理由 */
export type CollectLogosEnd =
  /** 入力が終わった（録画の切り出しなど）。collect-logosが自分で終了した */
  | 'eof'
  /** onLogoがtrueを返した（必要なロゴがそろった） */
  | 'done'
  /** 時間切れ */
  | 'timeout'
  /** 呼び出し側のsignalで中断した */
  | 'aborted'
  /** 入力が途中で切れた（受信を高い優先度の利用者に取られた、接続が切れたなど） */
  | 'interrupted';

/** {@link collectLogos}の結果 */
export interface CollectLogosResult {
  end: CollectLogosEnd;
  /** 読めたロゴの行数（重複を含む） */
  received: number;
  /** 読み捨てた行数 */
  skipped: number;
  /** collect-logosの終了コード。シグナルで終わったときはnull */
  exitCode: number | null;
  /** 標準エラーの末尾（失敗の原因を残すため） */
  stderrTail: string;
}

/** {@link collectLogos}の設定 */
export interface CollectLogosOptions {
  /** mirakc-aribの実行ファイル */
  command: string;
  /** 放送TS。終わったとき、止めるときはこのアダプタがdestroyする */
  input: Readable;
  /** 全体の時間切れ（ミリ秒） */
  timeoutMs: number;
  /** ロゴを1件受け取るたびに呼ぶ（順番に、待ってから次へ）。trueを返すと集め終わりとして止める */
  onLogo: (logo: CollectedLogo) => boolean | Promise<boolean>;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** SIGTERMのあと、この時間（ミリ秒）でSIGKILLに切り替える。既定5秒 */
  killGraceMs?: number;
}

const TAIL_BYTES = 4 * 1024;

/**
 * collect-logosにTSを流し、ロゴを受け取る
 *
 * @param options 実行ファイル、入力、時間切れ、ロゴを受ける関数など
 * @returns 止めた理由と、読めた行数などの結果
 * @throws ツールが見つからないなど、起動できなかったとき
 */
export async function collectLogos(options: CollectLogosOptions): Promise<CollectLogosResult> {
  const { command, input, timeoutMs, onLogo, signal, killGraceMs = 5_000 } = options;
  const child: ChildProcess = spawn(command, ['collect-logos'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MIRAKC_ARIB_LOG: 'warn' },
  });
  const { stdin, stdout, stderr } = child;
  if (stdin === null || stdout === null || stderr === null) {
    throw new Error('collect-logosの入出力を開けなかった');
  }

  // 終わり方。止めるシグナルはcallbackの中で立つので、型の絞り込みに左右されない入れ物に持つ
  const state: { end: CollectLogosEnd | null } = { end: null };
  let stderrTail = '';
  let killTimer: NodeJS.Timeout | undefined;
  const stop = (reason: CollectLogosEnd) => {
    state.end ??= reason;
    input.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => child.kill('SIGKILL'), killGraceMs);
      killTimer.unref();
    }
  };

  const closed = new Promise<{ code: number | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code });
    });
  });
  // 起動できなかったとき（ENOENTなど）に、待つ前の拒否が未処理にならないようにする
  closed.catch(() => undefined);
  // 先に終了されると書き込みがEPIPEになる。入力は別に見ているので、ここでは無視する
  stdin.on('error', () => undefined);
  stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-TAIL_BYTES);
  });
  // 入力が自分から終わった（EOF）ときは、stdinを閉じてcollect-logosに終わらせる。切れたときは中断として止める
  input.once('error', () => {
    stop('interrupted');
  });
  input.once('aborted', () => {
    stop('interrupted');
  });
  input.pipe(stdin);

  const timer = setTimeout(() => {
    stop('timeout');
  }, timeoutMs);
  const onAbort = () => {
    stop('aborted');
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted === true) onAbort();

  let received = 0;
  let skipped = 0;
  try {
    const lines = createInterface({ input: stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (state.end !== null) break;
      const logo = parseLogoLine(line);
      if (logo === null) {
        if (line.trim() !== '') skipped += 1;
        continue;
      }
      received += 1;
      if (await onLogo(logo)) {
        stop('done');
        break;
      }
    }
    const { code } = await closed;
    return { end: state.end ?? 'eof', received, skipped, exitCode: code, stderrTail };
  } catch (error) {
    stop('aborted');
    await closed.catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
    signal?.removeEventListener('abort', onAbort);
    input.destroy();
  }
}
