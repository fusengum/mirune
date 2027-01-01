/**
 * 再生セッション（POST /api/playback/sessions）の依頼の組み立てと、応答の読み取り。副作用なし。
 * 通信はcomponents/Player.tsxのbeginが行う。
 *
 * @see docs/design/playback.md §3
 * @module
 */
import { type Resolution, isResolution } from '@mirune/shared/domain';
import { type AudioSelection, DEFAULT_AUDIO } from '@mirune/shared/playback';
import { isSameAudio } from './player-audio';
import type { Live } from './player-types';

/** セッションの依頼の入力 */
export interface SessionRequestInput {
  /** 再生する映像のID */
  mediaId: number;
  /** 解像度。既定のときはnull */
  resolution: Resolution | null;
  /** 始める位置（録画の秒） */
  startSec: number;
  /** 再生できるコーデック */
  codecs: unknown;
  /** 終えるセッション（始め直し）。なければnull */
  replaceId: string | null;
  /** 選んでいる音声 */
  audio: AudioSelection;
  /** 音声のフィルターを作り直さない（音声の形式の変化で止まった位置からの作り直し。sharedのkeepAudioFilters） */
  keepAudioFilters?: boolean;
}

/**
 * 依頼の本文。送らない項目（既定の解像度・主音声・始め直しでない）は載せない
 *
 * @param input 依頼の入力
 * @returns 依頼の本文
 */
export function buildSessionRequest(input: SessionRequestInput): Record<string, unknown> {
  return {
    mediaId: input.mediaId,
    ...(input.resolution === null ? {} : { resolution: input.resolution }),
    startSec: input.startSec,
    codecs: input.codecs,
    ...(input.replaceId === null ? {} : { replaceSessionId: input.replaceId }),
    ...(isSameAudio(input.audio, DEFAULT_AUDIO) ? {} : { audio: input.audio }),
    ...(input.keepAudioFilters === true ? { keepAudioFilters: true } : {}),
  };
}

/** セッションの応答の本文（サーバーの値。足りない項目がありうる） */
export interface SessionResponseBody {
  /** セッションのID */
  sessionId?: string;
  /** メディアのプレイリストのURL */
  playlistUrl?: string;
  /** マスターのプレイリストのURL */
  masterPlaylistUrl?: string;
  /** セッションの映像の0秒が、録画の頭から何秒の位置か */
  originSec?: number;
  /** 解像度 */
  resolution?: string;
  /** 録画中の番組か */
  recording?: boolean;
  /** 元の記録から読める範囲の先（秒）。録画が終わっていればnull */
  readableSec?: number | null;
  /** 生放送からの遅れ（秒）。分からなければnull */
  delaySec?: number | null;
  /** 字幕があるか */
  captions?: boolean;
  /** データ放送があるか */
  dataBroadcast?: boolean;
  /** 音声の数 */
  audioCount?: number;
  /** 頼んだ副音声が始めた位置になく、主音声で始めたか */
  audioFallback?: boolean;
  /** 映像の最初のコマが、セッションの0秒より遅れる秒数 */
  videoLeadSec?: number;
  /** エラーのコード */
  error?: string;
}

/** セッションの応答の読み取り結果 */
export type SessionOutcome =
  | {
      kind: 'ok';
      sessionId: string;
      /** メディアのプレイリスト（hls.jsが読む） */
      playlistUrl: string;
      /** マスターのプレイリスト（Safariのそのままの再生が読む）。なければメディアのもの */
      masterUrl: string;
      /** セッションの映像の0秒が、録画の頭から何秒の位置か */
      originSec: number;
      /** 映像の最初のコマが、セッションの0秒（音声の頭）より何秒遅れて出るか。Safariのそのままの再生は映像の頭を0秒とする */
      videoLeadSec: number;
      /** 解像度。分からなければnull */
      resolution: Resolution | null;
      /** 録画中の番組の状態 */
      live: Live;
      /** 頼んだ副音声が始めた位置になく、主音声で始めた */
      audioFallback: boolean;
    }
  /** 放送画質がもう読めない。変換済みがあるので、そちらで続ける */
  | { kind: 'use-converted' }
  | { kind: 'error'; code: string | undefined };

/**
 * セッションの応答を読み取る
 *
 * @param ok 応答が成功か
 * @param body 応答の本文（読めなければnull）
 * @param context 見ている映像と、変換済みがあるか
 * @returns 読み取り結果
 */
export function interpretSessionResponse(
  ok: boolean,
  body: SessionResponseBody | null,
  context: { targetVariant: 'broadcast' | 'converted'; hasConverted: boolean },
): SessionOutcome {
  if (!ok || body?.sessionId === undefined || body.playlistUrl === undefined) {
    // 放送画質の録画がもう読めないとき、変換済みがあればそちらで続ける
    if (
      (body?.error === 'source_unavailable' || body?.error === 'ring_unreadable') &&
      context.targetVariant === 'broadcast' &&
      context.hasConverted
    ) {
      return { kind: 'use-converted' };
    }
    return { kind: 'error', code: body?.error };
  }
  return {
    kind: 'ok',
    sessionId: body.sessionId,
    playlistUrl: body.playlistUrl,
    masterUrl: body.masterPlaylistUrl ?? body.playlistUrl,
    originSec: body.originSec ?? 0,
    videoLeadSec: body.videoLeadSec ?? 0,
    resolution: isResolution(body.resolution) ? body.resolution : null,
    live: {
      sessionId: body.sessionId,
      recording: body.recording === true,
      readableSec: body.readableSec ?? null,
      delaySec: body.delaySec ?? null,
      captions: body.captions === true,
      dataBroadcast: body.dataBroadcast === true,
      audioCount: body.audioCount ?? 0,
    },
    audioFallback: body.audioFallback === true,
  };
}

/**
 * セッションを頼む（POST /api/playback/sessions）。通信が失敗したら例外を投げる（呼び出し側が「再生できません」にする）。
 * 本文が読めなくても（空・壊れた応答）、エラーとして扱う
 *
 * @param input 依頼の入力
 * @param context 見ている映像と、変換済みがあるか
 * @param fetchImpl 通信の関数（テストで差し替える）
 * @returns 読み取り結果
 * @throws 通信が失敗したとき
 */
export async function requestSession(
  input: SessionRequestInput,
  context: { targetVariant: 'broadcast' | 'converted'; hasConverted: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<SessionOutcome> {
  const response = await fetchImpl('/api/playback/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildSessionRequest(input)),
  });
  const body = (await response.json().catch(() => null)) as SessionResponseBody | null;
  return interpretSessionResponse(response.ok, body, context);
}
