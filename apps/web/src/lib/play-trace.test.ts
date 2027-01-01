import { describe, expect, it } from 'vitest';
import { createPlayTrace, formatTrace } from './play-trace';

describe('createPlayTrace', () => {
  it('操作からの累計と、前の印との差を並べる。同じ名前は最初の1回だけ', () => {
    let t = 1000;
    const trace = createPlayTrace(() => t);
    t = 1120;
    trace.mark('応答');
    t = 1500;
    trace.mark('最初の断片');
    t = 1600;
    trace.mark('応答');
    t = 4700;
    trace.mark('再生');
    expect(trace.summary()).toEqual([
      { label: '応答', atMs: 120, stepMs: 120 },
      { label: '最初の断片', atMs: 500, stepMs: 380 },
      { label: '再生', atMs: 3700, stepMs: 3200 },
    ]);
  });

  it('finishのあとの印は無視する', () => {
    let t = 0;
    const trace = createPlayTrace(() => t);
    t = 10;
    trace.mark('a');
    trace.finish();
    t = 20;
    trace.mark('b');
    expect(trace.summary().map((r) => r.label)).toEqual(['a']);
  });

  it('コンソールの1行にまとめる。補足があれば最後に添える', () => {
    const rows = [{ label: '応答', atMs: 120, stepMs: 120 }];
    expect(formatTrace('開始', rows)).toBe('[再生の計測] 開始：応答 120ms（+120）');
    expect(formatTrace('開始', rows, { 断片数: 2, live: 1 })).toBe(
      '[再生の計測] 開始：応答 120ms（+120）（断片数=2 live=1）',
    );
  });

  it('補足は最初の値だけを残し、finishのあとは無視する', () => {
    const trace = createPlayTrace(() => 0);
    trace.note('断片数', 1);
    trace.note('断片数', 5);
    trace.finish();
    trace.note('live', 1);
    expect(trace.notes()).toEqual({ 断片数: 1 });
  });
});
