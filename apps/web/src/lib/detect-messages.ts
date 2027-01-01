/**
 * ネットワーク越しのマシンのチューナーの検出の結果を、画面に出す形にする。
 *
 * 注意の文はsharedのremoteHostNoticesにある。副作用のない関数と定数にまとめ、単体テストで内部用語と文末を見る。
 *
 * @see docs/design/tuner-pc.md §2.4
 * @module
 */

import type { SetupTaskResult } from '@mirune/shared/domain';
import type { LocalSummary } from './local-tuners';
import { localFoundTitle } from './setup-messages';
import {
  type RemoteHostNotice,
  type RemoteHostNoticeProbe,
  type UpstreamDecode,
  remoteHostNotices,
  remoteSoftwareLabel,
} from '@mirune/shared/mirakc-remote';

/** 検出のタスクの結果（`detect-tuners`）。 */
export type DetectResult = Extract<SetupTaskResult, { kind: 'detect-tuners' }>;

export const DETECT_RESULT_TITLE = '検出の結果';

const SKIPPED_REASON_LABELS = {
  disabled: '無効',
  fault: '故障',
  unsupported_types: '対応していない放送',
} as const;

/** 復号の結果の文。判定の結果の文（setup-messages.tsのdecodeJudgmentText）と同じ言い方にする */
const DECODE_TEXTS: Record<Exclude<UpstreamDecode, 'unknown'>, string> = {
  upstream: 'チューナーのあるマシンで復号できます',
  server: 'チューナーのあるマシンでは復号しません',
};

/** 放送を受信して確かめる判定ができなかったときの文。受信できなかったか、受信したが判定できなかったかを言い分ける */
const DECODE_PROBE_UNKNOWN_TEXTS = {
  noReception:
    'チューナーのあるマシンで復号できるかを判定できませんでした（判定のための無料の放送を受信できませんでした）',
  undecided:
    'チューナーのあるマシンで復号できるかを判定できませんでした（受信した放送から、復号されているかを判断できませんでした）',
} as const;

/** 放送を受信して確かめる前の、古い検出の結果で、相手の設定から復号の場所を確認できなかったときの文 */
const DECODE_SETTING_UNKNOWN_TEXT =
  'チューナーのあるマシンの設定から、復号できるかを確認できませんでした';

/**
 * 検出の結果の「復号」の行の文。放送を受信して確かめた判定（decodeProbe）を優先し、
 * 判定のない古い結果だけ、相手のソフトの設定から読んだ値（decode）を使う。
 *
 * @param result 検出の結果
 * @returns 文。どちらもない古い結果はundefined（行を出さない）
 */
function decodeFactText(result: DetectResult): string | undefined {
  const probe = result.decodeProbe;
  if (probe !== undefined) {
    if (probe.result !== 'unknown') return DECODE_TEXTS[probe.result];
    return probe.channel === null
      ? DECODE_PROBE_UNKNOWN_TEXTS.noReception
      : DECODE_PROBE_UNKNOWN_TEXTS.undecided;
  }
  if (result.decode === undefined) return undefined;
  return result.decode === 'unknown' ? DECODE_SETTING_UNKNOWN_TEXT : DECODE_TEXTS[result.decode];
}

/** 検出の結果の事実の1項目（ラベルと値）。 */
export interface DetectFact {
  label: string;
  value: string;
}

/**
 * 検出の結果の事実の並び（相手のソフトとバージョン、使用できるチューナーの数、除いたもの、使用中だったもの、復号の場所）を作る。
 * 古い結果（ソフトや復号を読む前のもの）は、ない項目を出さない。復号の行は、放送を受信して確かめた判定を優先する。
 *
 * @param result 検出の結果
 * @returns 画面に出す事実の配列
 */
export function detectFacts(result: DetectResult): DetectFact[] {
  const facts: DetectFact[] = [];
  if (result.software !== undefined) {
    facts.push({
      label: '接続先のソフト',
      value: remoteSoftwareLabel({ software: result.software, version: result.version ?? null }),
    });
  }
  facts.push({ label: '使用できるチューナー', value: `${result.tuners.length}本` });
  if (result.skipped !== undefined && result.skipped.length > 0) {
    facts.push({
      label: '除いたチューナー',
      value: result.skipped
        .map((t) => `${t.name}（${SKIPPED_REASON_LABELS[t.reason]}）`)
        .join('、'),
    });
  }
  if (result.busy !== undefined && result.busy.length > 0) {
    facts.push({
      label: '検出時にほかのソフトが使用中',
      value: result.busy
        .map((t) => `${t.name}（利用者${t.users.map((u) => u.id).join('、')}）`)
        .join('、'),
    });
  }
  const decode = decodeFactText(result);
  if (decode !== undefined) facts.push({ label: '復号', value: decode });
  return facts;
}

/**
 * このマシンのチューナーの検出の結果の事実の並びを作る。該当するものだけ出す。
 *
 * @param input チューナーの要約（`summary`）、新しく見つかった本数（`added`）、見つからなかったチューナーの名前（`missing`）
 * @returns 画面に出す事実の配列
 * @see docs/design/isdb-scanner-ui.md §2.3
 */
export function localDetectFacts(input: {
  summary: LocalSummary;
  added: number;
  missing: readonly string[];
}): DetectFact[] {
  const facts: DetectFact[] = [
    {
      label: '見つかったチューナー',
      value: localFoundTitle(input.summary.models, input.summary.total),
    },
  ];
  if (input.added > 0) {
    facts.push({
      label: '新しく見つかったチューナー',
      value: `${input.added}本（用途は「使用しない」で一覧に追加しました）`,
    });
  }
  if (input.missing.length > 0) {
    facts.push({
      label: '見つからなかったチューナー',
      value: `${input.missing.length}本（${input.missing.join('、')}。一覧に残しています）`,
    });
  }
  if (input.summary.busyCount > 0) {
    facts.push({
      label: '検出時に使用中',
      value: `${input.summary.busyCount}本（全録や予約録画で使用中のチューナーを含みます）`,
    });
  }
  return facts;
}

/**
 * 検出の結果と、Miruneが使用する本数（全録用または予約・視聴用にした数）、配置パターンから出す注意を作る。
 * 本数は画面で用途を変えるたびに変わる。
 *
 * @param result 検出の結果
 * @param input Miruneが使用する本数（`forMirune`）と、配置パターン（`pattern`。未選択はnull）
 * @returns 注意の配列
 */
export function detectNotices(
  result: DetectResult,
  input: { forMirune: number; pattern: number | null },
): RemoteHostNotice[] {
  const probe: RemoteHostNoticeProbe = {
    tuners: { usable: result.tuners, busy: result.busy ?? [] },
    decode: result.decode ?? 'unknown',
  };
  return remoteHostNotices({ probe, ...input });
}

/**
 * 保存を止める注意（error）があるか判定する。
 *
 * @param notices 注意の配列
 * @returns errorの注意が1つでもあればtrue
 */
export const hasBlockingNotice = (notices: readonly RemoteHostNotice[]): boolean =>
  notices.some((n) => n.level === 'error');

/** 注意の水準ごとの色の種類。 */
export const NOTICE_TONES = { error: 'danger', warning: 'warn', info: 'info' } as const;
