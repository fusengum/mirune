import { describe, expect, it } from 'vitest';
import {
  type GuideMedia,
  decideProgramState,
  genreLegend,
  genreTone,
  keepRetentionOf,
  layoutColumn,
  playActionOf,
  statusLabel,
  statusNote,
} from './guide-status';

const jst = (text: string): Date => new Date(`${text}:00+09:00`);
const now = jst('2026-11-07T18:30');
const past = jst('2026-11-07T10:00');

let nextId = 1;
const converted = (status: string, over: Partial<GuideMedia> = {}): GuideMedia => ({
  id: nextId++,
  kind: 'converted',
  status,
  deleted: false,
  hasPath: status === 'ready',
  expiresAt: null,
  ...over,
});
const broadcast = (status: string, over: Partial<GuideMedia> = {}): GuideMedia => ({
  id: nextId++,
  kind: 'broadcast',
  status,
  deleted: false,
  hasPath: false,
  expiresAt: null,
  ...over,
});

describe('decideProgramState（番組の状態）', () => {
  it('変換済み：readyで本体のファイルがある変換版。再生画面（その変換版）へ', () => {
    const ready = converted('ready');
    const state = decideProgramState({
      media: [broadcast('available'), ready],
      startAt: past,
      now,
    });
    expect(state.status).toEqual({ kind: 'converted', mediaId: ready.id });
    expect(state.hasBroadcast).toBe(true);
    expect(state.canKeep).toBe(true);
    expect(state.dim).toBe(false);
    expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: ready.id });
  });

  it('readyでもファイルの場所がなければ変換済みにしない（再生できない）', () => {
    const state = decideProgramState({
      media: [converted('ready', { hasPath: false })],
      startAt: past,
      now,
    });
    expect(state.status.kind).not.toBe('converted');
  });

  it('変換版が複数（録画が途中で分かれた）なら、1つでも変換済みなら変換済み。最初の変換済みへ', () => {
    const waiting = converted('queued');
    const first = converted('ready');
    const second = converted('ready');
    const state = decideProgramState({ media: [waiting, first, second], startAt: past, now });
    expect(state.status).toEqual({ kind: 'converted', mediaId: first.id });
  });

  it.each(['ready', 'encoding', 'queued'])(
    '録画が途中で分かれ、前半の変換版が%sでも、続きを録画していれば録画中',
    (status) => {
      const air = broadcast('recording');
      const state = decideProgramState({
        media: [converted(status), air],
        startAt: past,
        now,
      });
      expect(state.status.kind).toBe('recording');
      expect(state.dim).toBe(false);
      expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
    },
  );

  it.each(['extracting', 'encoding', 'verifying'])('変換中：%s', (status) => {
    const state = decideProgramState({
      media: [broadcast('available'), converted(status)],
      startAt: past,
      now,
    });
    expect(state.status.kind).toBe('converting');
  });

  it('変換待ち：放送画質が残っていれば、放送画質で再生できる（薄くしない）', () => {
    const air = broadcast('available');
    const state = decideProgramState({
      media: [air, converted('queued')],
      startAt: past,
      now,
    });
    expect(state.status.kind).toBe('queued');
    expect(state.dim).toBe(false);
    expect(state.broadcastMediaId).toBe(air.id);
    expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
    expect(statusNote(state)).toBe('変換の順番待ちです。DR（放送画質）で再生できます。');
  });

  it('変換中・変換できませんでした：放送画質が残っていれば再生でき、言葉にもそう書く', () => {
    const air = broadcast('available');
    for (const status of ['encoding', 'failed']) {
      const state = decideProgramState({ media: [air, converted(status)], startAt: past, now });
      expect(state.dim).toBe(false);
      expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
      expect(statusNote(state)).toContain('DR（放送画質）で再生できます');
    }
  });

  it('変換できませんでした（放送画質が残っていれば、その旨も言う）', () => {
    const withBroadcast = decideProgramState({
      media: [broadcast('available'), converted('failed')],
      startAt: past,
      now,
    });
    expect(withBroadcast.status.kind).toBe('failed');
    expect(statusNote(withBroadcast)).toContain('DR（放送画質）の録画は残っているため');
    const without = decideProgramState({ media: [converted('failed')], startAt: past, now });
    expect(statusNote(without)).toBe('変換に失敗しました。');
    expect(playActionOf(without)).toEqual({ kind: 'none' });
  });

  it('変換を取り消した番組：DR（放送画質）が残っていれば再生でき、「変換はこれから行われます」とは言わない', () => {
    const air = broadcast('available');
    const state = decideProgramState({ media: [air, converted('cancelled')], startAt: past, now });
    expect(state.status.kind).toBe('cancelled');
    expect(statusLabel(state.status)).toBe('DRのみ');
    expect(state.dim).toBe(false);
    expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
    expect(statusNote(state)).toBe('変換は取り消されています。DR（放送画質）で再生できます。');
    expect(statusNote(state)).not.toContain('これから');
    // DRが上書きされたあとは、取り消した変換は表に出ない（削除された番組として扱う）
    const gone = decideProgramState({
      media: [broadcast('overwritten'), converted('cancelled')],
      startAt: past,
      now,
    });
    expect(gone.status).toEqual({ kind: 'missing', reason: 'gone' });
  });

  it('変換に失敗してDRを保存先へ残した番組は「DRのみ」。残す処理の途中・印のないコピーは今のまま「変換に失敗しました」', () => {
    const kept = broadcast('copied', { fallbackCopy: true });
    const state = decideProgramState({ media: [kept, converted('failed')], startAt: past, now });
    expect(state.status.kind).toBe('failed_kept');
    expect(statusLabel(state.status)).toBe('DRのみ');
    expect(statusNote(state)).toBe('変換に失敗したため、DR（放送画質）で残しています。');
    expect(state.dim).toBe(false);
    expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: kept.id });
    for (const air of [
      broadcast('available', { fallbackCopy: true }),
      broadcast('copied'),
      broadcast('copied', { fallbackCopy: true, deleted: true }),
    ]) {
      const other = decideProgramState({ media: [air, converted('failed')], startAt: past, now });
      expect(other.status.kind).toBe('failed');
    }
    // あとで変換できたら変換済み
    const ready = decideProgramState({ media: [kept, converted('ready')], startAt: past, now });
    expect(ready.status.kind).toBe('converted');
  });

  it('放送画質のみ：放送画質の記録があって変換版がない。再生できる', () => {
    const air = broadcast('available');
    const state = decideProgramState({ media: [air], startAt: past, now });
    expect(state.status.kind).toBe('broadcast_only');
    expect(statusLabel(state.status)).toBe('DRのみ');
    expect(state.canKeep).toBe(true);
    expect(state.dim).toBe(false);
    expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
  });

  it('DR（放送画質）のまま残す番組は「再生できます」で、変換しないことを言う。切り替えで取り下げた変換も同じ', () => {
    for (const air of [
      broadcast('available', { skipReason: 'dr_store' }),
      broadcast('copied', { skipReason: 'dr_store' }),
    ]) {
      for (const media of [[air], [air, converted('cancelled')]]) {
        const state = decideProgramState({ media, startAt: past, now });
        expect(state.status.kind).toBe('dr_stored');
        expect(statusLabel(state.status)).toBe('再生できます');
        expect(statusNote(state)).toBe('この番組は変換せずに、DR（放送画質）のまま残します。');
        expect(state.dim).toBe(false);
        expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
      }
    }
    // 切り替えの前の変換済みがあれば変換済み
    const ready = decideProgramState({
      media: [broadcast('available', { skipReason: 'dr_store' }), converted('ready')],
      startAt: past,
      now,
    });
    expect(ready.status.kind).toBe('converted');
  });

  it('変換しない理由のある「DRのみ」（残す時間帯の外など）には、「変換はこれから行われます」と言わない', () => {
    const outside = decideProgramState({
      media: [broadcast('available', { skipReason: 'outside_hours' })],
      startAt: past,
      now,
    });
    expect(outside.status.kind).toBe('broadcast_only');
    expect(statusNote(outside)).toBe(
      'DR（放送画質）の録画のみが残っています。DR（放送画質）で再生できます。',
    );
    const pending = decideProgramState({ media: [broadcast('available')], startAt: past, now });
    expect(statusNote(pending)).toContain('変換はこれから行われます。');
  });

  it('コピー済み（copied）と、全録を解除した局のリングに残っている放送画質（detached）も、再生できる', () => {
    for (const status of ['copied', 'detached']) {
      const air = broadcast(status);
      const state = decideProgramState({ media: [air], startAt: past, now });
      expect(state.status.kind, status).toBe('broadcast_only');
      expect(state.hasBroadcast, status).toBe(true);
      expect(state.canKeep, status).toBe(true);
      expect(state.dim, status).toBe(false);
      expect(playActionOf(state), status).toEqual({ kind: 'watch', mediaId: air.id });
    }
  });

  it('録画中は最初から再生できる', () => {
    // 全録の録画中（recording）も、録画中の予約のファイル（recording_file）も同じ
    for (const status of ['recording', 'recording_file']) {
      const state = decideProgramState({
        media: [broadcast(status, { hasPath: true })],
        startAt: past,
        now,
      });
      expect(state.status.kind, status).toBe('recording');
      expect(state.dim, status).toBe(false);
      expect(state.canKeep, status).toBe(true);
    }
    const air = broadcast('recording');
    const state = decideProgramState({ media: [air], startAt: past, now });
    expect(state.status.kind).toBe('recording');
    expect(state.dim).toBe(false);
    expect(playActionOf(state)).toEqual({ kind: 'watch', mediaId: air.id });
    expect(statusNote(state)).toBe('現在録画中です。最初から再生できます。');
  });

  it('再生できない番組は薄く出す（変換中・変換待ち・失敗で、放送画質も残っていない）', () => {
    const media = [[converted('encoding')], [converted('queued')], [converted('failed')]];
    for (const m of media) {
      const state = decideProgramState({ media: m, startAt: past, now });
      expect(state.dim).toBe(true);
      expect(playActionOf(state)).toEqual({ kind: 'none' });
    }
  });

  it('録画中', () => {
    const state = decideProgramState({
      media: [broadcast('recording')],
      startAt: jst('2026-11-07T18:00'),
      now,
    });
    expect(state.status.kind).toBe('recording');
  });

  it('録画していない：実体の行がなければnone。薄く出し、保存はできない', () => {
    const state = decideProgramState({ media: [], startAt: past, now });
    expect(state.status).toEqual({ kind: 'missing', reason: 'none' });
    expect(state.dim).toBe(true);
    expect(state.canKeep).toBe(false);
    expect(playActionOf(state)).toEqual({ kind: 'none' });
    expect(statusLabel(state.status)).toBe('録画していません');
  });

  it('消えた：削除済みの変換版・上書きされた放送画質だけが残っている。薄く出す', () => {
    const state = decideProgramState({
      media: [
        broadcast('overwritten'),
        converted('expired', { deleted: true }),
        converted('deleted', { deleted: true }),
      ],
      startAt: past,
      now,
    });
    expect(state.status).toEqual({ kind: 'missing', reason: 'gone' });
    expect(state.dim).toBe(true);
    expect(state.canKeep).toBe(false);
    expect(statusLabel(state.status)).toBe('削除されました');
  });

  it('削除済み（deleted_atあり）の行は、状態がreadyのままでも数えない', () => {
    const state = decideProgramState({
      media: [converted('ready', { deleted: true })],
      startAt: past,
      now,
    });
    expect(state.status).toEqual({ kind: 'missing', reason: 'gone' });
  });

  it('これから放送される番組は放送前（再生できないので薄く出す）', () => {
    const state = decideProgramState({ media: [], startAt: jst('2026-11-07T21:00'), now });
    expect(state.status.kind).toBe('upcoming');
    expect(state.dim).toBe(true);
  });

  it('状態の名前に内部の用語を使用しない', () => {
    const states = [
      decideProgramState({ media: [converted('ready')], startAt: past, now }),
      decideProgramState({ media: [converted('encoding')], startAt: past, now }),
      decideProgramState({ media: [converted('queued')], startAt: past, now }),
      decideProgramState({ media: [converted('failed')], startAt: past, now }),
      decideProgramState({ media: [broadcast('available')], startAt: past, now }),
      decideProgramState({ media: [broadcast('recording')], startAt: past, now }),
      decideProgramState({ media: [], startAt: past, now }),
      decideProgramState({ media: [], startAt: jst('2026-11-08T10:00'), now }),
    ];
    const text = states.flatMap((s) => [statusLabel(s.status), statusNote(s) ?? '']).join('\n');
    expect(text).not.toMatch(/ring|TS|HEVC|mirakc|EPG|queued|encoding|ready/i);
    expect(states.map((s) => statusLabel(s.status))).toEqual([
      '再生できます',
      '変換中',
      '変換待ち',
      '変換に失敗しました',
      'DRのみ',
      '録画中',
      '録画していません',
      '放送前',
    ]);
  });
});

describe('genreTone（ジャンルの色）', () => {
  it.each([
    [0, 'news'],
    [1, 'sports'],
    [2, 'info'],
    [3, 'drama'],
    [4, 'music_movie'],
    [5, 'variety'],
    [6, 'music_movie'],
    [7, 'anime'],
    [8, 'info'],
    [15, 'none'],
  ])('大分類 %iは %s', (lv1, tone) => {
    expect(genreTone([{ lv1, lv2: 0 }])).toBe(tone);
  });

  it('付属情報の種別（拡張）は飛ばして、次のジャンルで決定する', () => {
    expect(
      genreTone([
        { lv1: 14, lv2: 1 },
        { lv1: 7, lv2: 0 },
      ]),
    ).toBe('anime');
    expect(genreTone([{ lv1: 14, lv2: 1 }])).toBe('none');
  });

  it('先頭のジャンルで決定する。なし・壊れた値は色なし', () => {
    expect(genreTone([{ lv1: 3 }, { lv1: 7 }])).toBe('drama');
    for (const bad of [[], null, undefined, 'x', [{}], [{ lv1: 'a' }], [null]]) {
      expect(genreTone(bad)).toBe('none');
    }
  });
});

describe('genreLegend（色の凡例）', () => {
  it('どの色にも名前があり、色になる大分類がまとめて分かる', () => {
    const legend = genreLegend();
    expect(legend.map((e) => e.tone)).toEqual([
      'news',
      'sports',
      'drama',
      'variety',
      'anime',
      'music_movie',
      'info',
      'none',
    ]);
    const byTone = Object.fromEntries(legend.map((e) => [e.tone, e]));
    expect(byTone.info?.members).toEqual([
      '情報・ワイドショー',
      'ドキュメンタリー・教養',
      '劇場・公演',
      '趣味・教育',
      '福祉',
    ]);
    expect(byTone.music_movie?.members).toEqual(['音楽', '映画']);
    expect(byTone.anime?.members).toEqual(['アニメ・特撮']);
  });

  it('凡例の言葉に内部の言葉が入っていない', () => {
    for (const entry of genreLegend()) {
      expect(entry.label).not.toMatch(/ARIB|EIT|EPG|nibble|component/i);
    }
  });
});

describe('layoutColumn（1局の置き場所）', () => {
  const from = jst('2026-11-07T05:00');
  const to = jst('2026-11-08T05:00');
  const p = (id: number, start: string, end: string) => ({
    id,
    startAt: jst(start),
    endAt: jst(end),
  });

  it('日の始まりからの分で置く。入力の順序に関わらず開始順', () => {
    const placed = layoutColumn(
      [p(2, '2026-11-07T07:00', '2026-11-07T08:00'), p(1, '2026-11-07T05:00', '2026-11-07T07:00')],
      from,
      to,
    );
    expect(placed.map((x) => [x.item.id, x.startMin, x.endMin])).toEqual([
      [1, 0, 120],
      [2, 120, 180],
    ]);
  });

  it('日をまたぐ番組は、日の始まりと終わりで切る', () => {
    const placed = layoutColumn(
      [p(1, '2026-11-07T03:00', '2026-11-07T06:00'), p(2, '2026-11-08T04:00', '2026-11-08T06:00')],
      from,
      to,
    );
    expect(placed[0]).toMatchObject({ startMin: 0, endMin: 60, continuesBefore: true });
    expect(placed[1]).toMatchObject({
      startMin: 23 * 60,
      endMin: 24 * 60,
      continuesBefore: false,
      continuesAfter: true,
    });
  });

  it('日の外の番組は表示しない（終わりがちょうど日の始まり、始まりがちょうど日の終わり）', () => {
    const placed = layoutColumn(
      [p(1, '2026-11-07T04:00', '2026-11-07T05:00'), p(2, '2026-11-08T05:00', '2026-11-08T06:00')],
      from,
      to,
    );
    expect(placed).toEqual([]);
  });

  it('番組情報が重なっているとき（延長の途中など）は、あとから始まる番組を優先して前を切り詰める', () => {
    const placed = layoutColumn(
      [p(1, '2026-11-07T20:00', '2026-11-07T21:30'), p(2, '2026-11-07T21:00', '2026-11-07T22:00')],
      from,
      to,
    );
    expect(placed.map((x) => [x.item.id, x.startMin, x.endMin])).toEqual([
      [1, 15 * 60, 16 * 60],
      [2, 16 * 60, 17 * 60],
    ]);
  });

  it('同じ時刻に始まる番組が重なっているときは、あとの1つだけを出す（長さ0のマスは表示しない）', () => {
    const placed = layoutColumn(
      [p(1, '2026-11-07T20:00', '2026-11-07T21:00'), p(2, '2026-11-07T20:00', '2026-11-07T20:30')],
      from,
      to,
    );
    expect(placed.map((x) => x.item.id)).toEqual([2]);
  });

  it('番組のない時間帯は置かない（隙間のまま）', () => {
    const placed = layoutColumn(
      [p(1, '2026-11-07T05:00', '2026-11-07T06:00'), p(2, '2026-11-07T08:00', '2026-11-07T09:00')],
      from,
      to,
    );
    expect(placed[0]?.endMin).toBe(60);
    expect(placed[1]?.startMin).toBe(180);
  });
});

describe('keepRetentionOf（残すのをやめたあとに消える実体の期限）', () => {
  const d = (text: string) => jst(text);

  it('変換済み（再生できるもの）とDR（放送画質）のコピーの、それぞれいちばん早い期限', () => {
    const media = [
      converted('ready', { expiresAt: d('2026-11-20T10:00') }),
      converted('ready', { expiresAt: d('2026-11-18T10:00') }),
      broadcast('copied', { expiresAt: d('2026-11-19T10:00') }),
    ];
    expect(keepRetentionOf(media)).toEqual({
      converted: d('2026-11-18T10:00'),
      broadcast: d('2026-11-19T10:00'),
    });
  });

  it('削除済み・再生できない変換版・リングに残っているDR（放送画質）は数えない', () => {
    const media = [
      converted('ready', { expiresAt: d('2026-11-01T10:00'), deleted: true }),
      converted('ready', { expiresAt: d('2026-11-02T10:00'), hasPath: false }),
      converted('queued', { expiresAt: d('2026-11-03T10:00') }),
      broadcast('available', { expiresAt: d('2026-11-04T10:00') }),
      broadcast('detached', { expiresAt: d('2026-11-05T10:00') }),
      broadcast('copied', { expiresAt: d('2026-11-06T10:00'), deleted: true }),
    ];
    expect(keepRetentionOf(media)).toEqual({ converted: null, broadcast: null });
    expect(keepRetentionOf([])).toEqual({ converted: null, broadcast: null });
  });
});
