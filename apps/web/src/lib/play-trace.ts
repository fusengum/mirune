/**
 * 再生の開始・切り替えにかかった時間の計測（開発者向け。ブラウザのコンソールにだけ出す）。
 *
 * 操作（ボタン・切り替え）から、段階ごとのマーカーまでの経過ミリ秒を並べる。副作用はなく、時計は渡す。
 *
 * @see docs/design/playback.md §9.10
 * @module
 */

/** 1回の操作の計測 */
export interface PlayTrace {
  /** 操作した時刻（時計の値）。ブラウザのResource TimingのstartTimeと並べるのに使う */
  readonly startedAt: number;
  /** 段階に付ける補足（断片の数など）。コンソールの1行の最後に出る */
  note: (key: string, value: string | number) => void;
  /** 付けた補足のコピー */
  notes: () => Record<string, string | number>;
  /** 段階のマーカーを付ける。同じ名前は最初の1回だけ数える */
  mark: (label: string) => void;
  /** マーカーの経過（操作からの累計）と、前のマーカーからの差を並べた表（ミリ秒） */
  summary: () => { label: string; atMs: number; stepMs: number }[];
  /** もう出力したか */
  done: boolean;
  /** 出力したことを記録して、以後のマーカーと補足を無視する */
  finish: () => void;
}

/**
 * 計測を始める。呼んだ時刻を操作の時刻とする
 *
 * @param now 時計（ミリ秒）。既定は`performance.now()`。試験では偽物を渡す
 * @returns 計測
 */
export function createPlayTrace(now: () => number = () => performance.now()): PlayTrace {
  const start = now();
  const marks: { label: string; at: number }[] = [];
  const notes: Record<string, string | number> = {};
  const trace: PlayTrace = {
    startedAt: start,
    note: (key, value) => {
      if (!trace.done) notes[key] ??= value;
    },
    notes: () => ({ ...notes }),
    done: false,
    mark: (label) => {
      if (trace.done || marks.some((m) => m.label === label)) return;
      marks.push({ label, at: now() - start });
    },
    summary: () =>
      marks.map((m, index) => ({
        label: m.label,
        atMs: Math.round(m.at),
        stepMs: Math.round(m.at - (marks[index - 1]?.at ?? 0)),
      })),
    finish: () => {
      trace.done = true;
    },
  };
  return trace;
}

/**
 * コンソールに出す1行（「操作 → 応答 +120 → …」）を作る
 *
 * @param kind 計測の種類（「開始」「切り替え」など）
 * @param rows {@link PlayTrace.summary}の結果
 * @param notes {@link PlayTrace.notes}の結果。行の最後に`key=value`で並べる
 * @returns 1行の文字列
 */
export function formatTrace(
  kind: string,
  rows: { label: string; atMs: number; stepMs: number }[],
  notes: Record<string, string | number> = {},
): string {
  const extra = Object.entries(notes)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const steps = rows.map((r) => `${r.label} ${r.atMs}ms（+${r.stepMs}）`).join(' → ');
  return `[再生の計測] ${kind}：${steps}${extra === '' ? '' : `（${extra}）`}`;
}
