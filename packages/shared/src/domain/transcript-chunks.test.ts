import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_CHUNK_MS, pickChunkSegments, planTranscriptChunks } from './transcript-chunks';

/* 文字起こしの区切り（docs/design/transcript-search.md §7.3）。300秒ずつ、5秒重ねる */

describe('区切りの決め方', () => {
  it('長さが0以下なら区切りなし。300秒までは1つ', () => {
    expect(planTranscriptChunks(0)).toEqual([]);
    expect(planTranscriptChunks(TRANSCRIPT_CHUNK_MS)).toEqual([
      { index: 0, startMs: 0, endMs: 300_000 },
    ]);
  });

  it('300秒を超えたら、5秒重ねて次の区切り。最後は全体の終わりまで', () => {
    expect(planTranscriptChunks(300_001)).toEqual([
      { index: 0, startMs: 0, endMs: 300_000 },
      { index: 1, startMs: 295_000, endMs: 300_001 },
    ]);
    const hour = planTranscriptChunks(3_600_000);
    expect(hour).toHaveLength(13);
    expect(hour.at(-1)?.endMs).toBe(3_600_000);
    // 隣どうしは5秒重なる
    for (let i = 1; i < hour.length; i++) {
      expect(hour[i - 1]?.endMs).toBe((hour[i]?.startMs ?? 0) + 5000);
    }
  });
});

describe('区切りのつなぎ', () => {
  const chunks = planTranscriptChunks(600_000); // 0〜300000、295000〜595000、590000〜600000
  const at = (startMs: number) => ({ startMs, endMs: startMs + 1000, text: `s${startMs}` });
  const chunk = (index: number) => {
    const found = chunks[index];
    if (found === undefined) throw new Error('区切りがない');
    return found;
  };

  it('重ねた5秒の真ん中（297500）を境に、前は境より前、後ろは境以後に始まる区間を採る', () => {
    // 最初の区切り：297499は採り、297500は採らない
    expect(
      pickChunkSegments(chunk(0), [at(297_499), at(297_500)], chunks.length).map((s) => s.startMs),
    ).toEqual([297_499]);
    // 2つ目の区切りの頭は295000。境（297500）は頭から2500。2499は採らず、2500は採る
    expect(
      pickChunkSegments(chunk(1), [at(2499), at(2500)], chunks.length).map((s) => s.startMs),
    ).toEqual([297_500]);
  });

  it('どの区間も、前後どちらかの区切りから、ちょうど1回採られる', () => {
    const picked: number[] = [];
    for (const absolute of [0, 100_000, 297_499, 297_500, 297_501, 592_499, 592_500, 599_000]) {
      for (const c of chunks) {
        const local = absolute - c.startMs;
        if (local < 0 || local >= c.endMs - c.startMs) continue;
        picked.push(...pickChunkSegments(c, [at(local)], chunks.length).map((s) => s.startMs));
      }
    }
    expect(picked.sort((a, b) => a - b)).toEqual([
      0, 100_000, 297_499, 297_500, 297_501, 592_499, 592_500, 599_000,
    ]);
  });

  it('最初の区切りの頭と最後の区切りの終わりは、境がないので全部採る。時刻はPCMの頭からに直す', () => {
    expect(pickChunkSegments(chunk(0), [at(0)], chunks.length)).toHaveLength(1);
    expect(pickChunkSegments(chunk(2), [at(9000)], chunks.length)[0]).toMatchObject({
      startMs: 599_000,
      endMs: 600_000,
    });
    // 区切りが1つだけなら全部
    const [only] = planTranscriptChunks(100_000);
    if (only === undefined) throw new Error('区切りがない');
    expect(pickChunkSegments(only, [at(0), at(99_000)], 1)).toHaveLength(2);
  });
});
