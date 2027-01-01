/**
 * 分かれた録画を1本のシークバーにつなぐタイムラインの計算（副作用なし）。
 *
 * DBの形は変えず、`getWatchTarget`が集めた録画ごとの情報から作る。
 *
 * - タイムラインの秒：タイムラインの頭（最初の録画の頭）から放送の時間で数えた秒。シークバー、位置の表示、CMの区間、チャプターが使う
 * - 録画の秒：その録画の頭からの秒。セッションの開始やstreamerとのやり取りはこの秒のまま
 *   （録画の秒 = タイムラインの秒 − startSec + trimHeadSec）
 *
 * @see docs/design/split-recordings.md §3、§4.2、§6.1、§6.2
 * @module
 */
import type { CmRange } from './player-cm';

/** これより小さい重なり・空きは、時刻の丸めの差として境目に合わせる（秒） */
export const TIMELINE_SNAP_SEC = 2;

/** 録画の1つの実体（DR／変換済み）について、タイムラインを作るのに要る情報 */
export interface PartVariantInput {
  mediaId: number;
  /** 実体の長さ（ミリ秒）。分からなければnull */
  durationMs: number | null;
  /** 録画中のDR（終わりが伸びていく） */
  recording?: boolean;
  /** 自動削除などの期限。なければnull */
  expiresAt?: Date | null;
  /** DRの保存先：残した番組のコピー（copy）、全録から外した局のリング（detached）、全録中のリング（null）。期限の文の種類を決める */
  stored?: 'copy' | 'detached' | null;
}

/** 録画（同じ録画の番号の実体のまとまり）。再生できる実体がなければタイムラインに入らない */
export interface TimelinePartInput {
  /** 録画の識別子 */
  key: string;
  /** 録画の頭の時刻。分からなければ`null` */
  recordedFrom: Date | null;
  /** 録画の終わりの時刻。分からなければ`null` */
  recordedTo: Date | null;
  /** DRの実体。なければ`null` */
  broadcast: PartVariantInput | null;
  /** 変換済みの実体。なければ`null` */
  converted: PartVariantInput | null;
  /** CMの区間（録画の秒）。解析がなければnull */
  cm: { broadcast: CmRange[]; converted: CmRange[] } | null;
}

/** タイムラインを作るときの番組の情報 */
export interface TimelineProgramInput {
  startAt: Date;
  endAt: Date;
  durationMs: number;
}

/** 録画の実体の種類。DR（放送画質）か変換済み */
export type VariantKind = 'broadcast' | 'converted';

/** タイムラインの録画の1つの実体 */
export interface PartVariant {
  mediaId: number;
  /** 録画中のDR */
  recording: boolean;
  /** 自動削除などの期限。なければ`null` */
  expiresAt: Date | null;
  /** DRの保存先。{@link PartVariantInput}の`stored`と同じ */
  stored: 'copy' | 'detached' | null;
}

/** タイムラインに入る録画1つ分 */
export interface TimelinePart {
  key: string;
  /** タイムラインの秒での頭 */
  startSec: number;
  /** タイムラインの上での長さ（trimHeadSecを引いたあと、秒） */
  durationSec: number;
  /** 前の録画と重なる分（録画の秒）。録画の秒 = タイムラインの秒 − startSec + trimHeadSec */
  trimHeadSec: number;
  /** DRの実体。なければ`null` */
  broadcast: PartVariant | null;
  /** 変換済みの実体。なければ`null` */
  converted: PartVariant | null;
  /** CMの区間（録画の秒）。解析がなければ`null` */
  cm: { broadcast: CmRange[]; converted: CmRange[] } | null;
}

/** タイムラインの録画がない区間（タイムラインの秒） */
export interface TimelineGap {
  startSec: number;
  endSec: number;
}

/** 分かれた録画をつないだ、番組全体のタイムライン */
export interface WatchTimeline {
  /** 頭の早い順。1つ以上 */
  parts: TimelinePart[];
  /** 録画がない区間（2秒未満の空きは入れない） */
  gaps: TimelineGap[];
  /** 最後の録画の終わり（タイムラインの秒） */
  totalSec: number;
  /** タイムラインの頭が番組の先頭より何ミリ秒後か（続きの位置の計算に使う） */
  offsetMs: number;
  /** 最後の録画が録画中 */
  recording: boolean;
}

/**
 * 入力の実体を、タイムラインの実体にする
 *
 * @param input 実体の入力
 * @returns 実体。入力が`null`なら`null`
 */
function variantOf(input: PartVariantInput | null): PartVariant | null {
  return input === null
    ? null
    : {
        mediaId: input.mediaId,
        recording: input.recording === true,
        expiresAt: input.expiresAt ?? null,
        stored: input.stored ?? null,
      };
}

/**
 * 録画の長さ（ミリ秒）。録画中のDRは番組の終わりまで。そうでなければ変換済み、DR、
 * 録画の頭と終わりの差、番組の長さの順
 *
 * @param part 録画
 * @param from 録画の頭の時刻
 * @param program 番組の情報
 * @returns 録画の長さ（ミリ秒）
 */
function partDurationMs(
  part: TimelinePartInput,
  from: Date,
  program: TimelineProgramInput,
): number {
  if (part.broadcast?.recording === true) {
    return Math.max(0, program.endAt.getTime() - from.getTime());
  }
  const known = part.converted?.durationMs ?? part.broadcast?.durationMs ?? null;
  if (known !== null && known > 0) return known;
  if (part.recordedTo !== null) return Math.max(0, part.recordedTo.getTime() - from.getTime());
  return program.durationMs;
}

/**
 * タイムラインを作る。再生できる実体のない録画と、前の録画にすっぽり入る録画は入れない。
 * 入れる録画が1つもなければnull
 *
 * @param inputs 録画ごとの情報
 * @param program 番組の情報
 * @returns タイムライン。録画が1つもなければ`null`
 */
export function buildWatchTimeline(
  inputs: readonly TimelinePartInput[],
  program: TimelineProgramInput,
): WatchTimeline | null {
  const playable = inputs
    .filter((p) => p.broadcast !== null || p.converted !== null)
    .map((p, index) => ({ p, index, from: p.recordedFrom ?? program.startAt }))
    .sort((a, b) => a.from.getTime() - b.from.getTime() || a.index - b.index);
  const first = playable[0];
  if (first === undefined) return null;

  // 休止明けなど、録画が番組の始まりより前から始まるときは、タイムラインの頭を番組の始まりにし、頭の分は「番組の前」として
  // タイムラインの外に置く（最初の録画のtrimHeadSec）。録画ぜんぶが番組の前なら切らない（再生できなくなるため）
  const leadSec = (program.startAt.getTime() - first.from.getTime()) / 1000;
  const firstLengthSec = partDurationMs(first.p, first.from, program) / 1000;
  const preRollSec = leadSec >= TIMELINE_SNAP_SEC && leadSec < firstLengthSec ? leadSec : 0;
  const headMs = first.from.getTime() + preRollSec * 1000;
  const parts: TimelinePart[] = [];
  const gaps: TimelineGap[] = [];
  let prevEnd = 0;

  for (const { p, from } of playable) {
    const lengthSec = partDurationMs(p, from, program) / 1000;
    if (lengthSec <= 0) continue;
    const rawStart = (from.getTime() - headMs) / 1000;
    let startSec = rawStart;
    let trimHeadSec = 0;
    if (parts.length === 0) {
      startSec = 0;
      trimHeadSec = preRollSec;
    } else {
      if (rawStart < prevEnd) {
        const overlap = prevEnd - rawStart;
        startSec = prevEnd;
        // 2秒未満の重なりは前の終わりに合わせるだけ。2秒以上は次の録画の頭から切る
        if (overlap >= TIMELINE_SNAP_SEC) trimHeadSec = overlap;
      } else if (rawStart - prevEnd < TIMELINE_SNAP_SEC) {
        // 2秒未満の空きは境目。録画がない区間にはしない
        startSec = prevEnd;
      } else {
        gaps.push({ startSec: prevEnd, endSec: rawStart });
      }
    }
    const durationSec = lengthSec - trimHeadSec;
    // 前の録画の範囲にすっぽり入る録画はタイムラインに入れない
    if (durationSec <= 0) continue;
    parts.push({
      key: p.key,
      startSec,
      durationSec,
      trimHeadSec,
      broadcast: variantOf(p.broadcast),
      converted: variantOf(p.converted),
      cm: p.cm,
    });
    prevEnd = startSec + durationSec;
  }

  const last = parts[parts.length - 1];
  if (last === undefined) return null;
  return {
    parts,
    gaps,
    totalSec: last.startSec + last.durationSec,
    offsetMs: headMs - program.startAt.getTime(),
    recording: last.broadcast?.recording === true,
  };
}

/** タイムラインの秒が指す場所 */
export type Located =
  | { kind: 'part'; partIndex: number; partSec: number }
  | {
      kind: 'gap';
      gapIndex: number;
      /** 録画がない区間を選んだときに再生する、次の録画の頭（録画の秒） */
      next: { partIndex: number; partSec: number };
    };

/**
 * タイムラインの秒がどの録画の何秒（録画の秒）かを求める。区間は [頭, 終わり) で、接している境目は次の録画に属する。
 * 録画がない区間は、次の録画の頭を添えて返す。0未満は頭、全長以上は最後の録画の終わりに丸める
 *
 * @param timeline タイムライン
 * @param lineSec タイムラインの秒
 * @returns 指す場所
 */
export function locate(timeline: WatchTimeline, lineSec: number): Located {
  const sec = Number.isFinite(lineSec) ? Math.max(0, lineSec) : 0;
  const lastIndex = timeline.parts.length - 1;
  const last = timeline.parts[lastIndex];
  if (last === undefined || sec >= timeline.totalSec) {
    return {
      kind: 'part',
      partIndex: Math.max(0, lastIndex),
      partSec: last === undefined ? 0 : last.durationSec + last.trimHeadSec,
    };
  }
  for (const [partIndex, part] of timeline.parts.entries()) {
    if (sec < part.startSec) {
      const gapIndex = timeline.gaps.findIndex((g) => g.endSec === part.startSec);
      const next = { partIndex, partSec: part.trimHeadSec };
      return gapIndex < 0 ? { kind: 'part', ...next } : { kind: 'gap', gapIndex, next };
    }
    if (sec < part.startSec + part.durationSec) {
      return { kind: 'part', partIndex, partSec: sec - part.startSec + part.trimHeadSec };
    }
  }
  return { kind: 'part', partIndex: lastIndex, partSec: last.durationSec + last.trimHeadSec };
}

/**
 * 録画の秒をタイムラインの秒にする
 *
 * @param timeline タイムライン
 * @param partIndex 録画の位置（`timeline.parts`の添字）
 * @param partSec 録画の秒
 * @returns タイムラインの秒。録画がなければ0
 */
export function toLineSec(timeline: WatchTimeline, partIndex: number, partSec: number): number {
  const part = timeline.parts[partIndex];
  return part === undefined ? 0 : part.startSec + partSec - part.trimHeadSec;
}

/**
 * 30秒・10秒の移動。録れている時間だけを数える（録画がない区間は数えず、そこに止まることもない）。
 * 頭と全長に丸める。録れている時間の境（録画の終わり＝次の録画の頭）は次の録画の頭にする
 *
 * @param timeline タイムライン
 * @param fromLineSec 移動前のタイムラインの秒
 * @param deltaSec 移動する秒（負なら戻る）
 * @returns 移動後のタイムラインの秒
 */
export function moveBy(timeline: WatchTimeline, fromLineSec: number, deltaSec: number): number {
  // 録れている時間だけを並べた軸での、各録画の頭
  const heads: number[] = [];
  let total = 0;
  for (const part of timeline.parts) {
    heads.push(total);
    total += part.durationSec;
  }
  const located = locate(timeline, fromLineSec);
  const here =
    located.kind === 'part'
      ? (heads[located.partIndex] ?? 0) +
        located.partSec -
        (timeline.parts[located.partIndex]?.trimHeadSec ?? 0)
      : (heads[located.next.partIndex] ?? 0);
  const target = Math.min(total, Math.max(0, here + (Number.isFinite(deltaSec) ? deltaSec : 0)));
  if (target >= total) return timeline.totalSec;
  for (const [i, part] of timeline.parts.entries()) {
    const head = heads[i] ?? 0;
    if (target < head + part.durationSec) return part.startSec + (target - head);
  }
  return timeline.totalSec;
}

/**
 * 録画ごとの実際の映像。希望の実体があればそれ、なければもう一方（録れている映像は必ずどちらかで再生する）。
 * どちらもなければnull（タイムラインには入らないので、通常は起きない）
 *
 * @param part 録画
 * @param wanted 希望の実体
 * @returns 実際に使う実体の種類。どちらもなければ`null`
 */
export function effectiveVariant(part: TimelinePart, wanted: VariantKind): VariantKind | null {
  if (part[wanted] !== null) return wanted;
  const other: VariantKind = wanted === 'broadcast' ? 'converted' : 'broadcast';
  return part[other] !== null ? other : null;
}

/**
 * 番組全体の「再生する映像」の最初の値：タイムラインのどれかの録画にDRがあればDR
 *
 * @param timeline タイムライン
 * @returns 最初に希望する実体の種類
 */
export function initialWantedVariant(timeline: WatchTimeline): VariantKind {
  return timeline.parts.some((p) => p.broadcast !== null) ? 'broadcast' : 'converted';
}

/**
 * CMの区間をタイムラインの秒に直して1本に並べる。録画ごとの実際の映像（effectiveVariant）の区間を使い、
 * 前の録画と重なって切った頭の分は落とし、録画の終わりで切る。解析のない録画は区間を出さない
 *
 * @param timeline タイムライン
 * @param wanted 希望の実体
 * @returns タイムラインの秒のCMの区間
 */
export function timelineCmSegments(timeline: WatchTimeline, wanted: VariantKind): CmRange[] {
  return timeline.parts.flatMap((part) => {
    const variant = effectiveVariant(part, wanted);
    const ranges = variant === null ? undefined : part.cm?.[variant];
    if (ranges === undefined) return [];
    const end = part.startSec + part.durationSec;
    return ranges.flatMap((r) => {
      const startSec = Math.max(part.startSec, r.startSec - part.trimHeadSec + part.startSec);
      const endSec = Math.min(end, r.endSec - part.trimHeadSec + part.startSec);
      return endSec > startSec ? [{ startSec, endSec }] : [];
    });
  });
}
