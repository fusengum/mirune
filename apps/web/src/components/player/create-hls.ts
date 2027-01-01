/**
 * hls.jsの作成とイベントの接続（`createHls`）。
 *
 * 再生画面でHLSの映像を再生するときに呼ぶ。映像の読み込み（`loadSource`・`attachMedia`）は呼び出し側が行う。
 *
 * @see docs/design/playback.md
 * @module
 */

import type Hls from 'hls.js';
import { hlsConfig } from '../../lib/player-attach';
import type { PlayTrace } from '../../lib/play-trace';
import { type PlaybackErrorReport, isUnrecoverableDetails } from '../../lib/player-recovery';
import { PLAYBACK_FAILED_MESSAGE } from '../../lib/player-types';
import { readDebugFlag } from '../../lib/player-storage';

interface Handlers {
  /** 終わりの近くか（近ければ、致命的なエラーは見終わったものとして扱う） */
  nearEnd: () => boolean;
  /** 見終わったものとして再生を終える */
  finish: () => void;
  /** 映像のエラーから回復を試みる。回復できないときは再生を失敗にする */
  handleMediaFailure: (info: {
    source: PlaybackErrorReport['source'];
    type: string;
    details: string;
    message: unknown;
    recoverable: boolean;
  }) => void;
  /** エラーをサーバーに報告する */
  reportError: (
    report: Omit<PlaybackErrorReport, 'mediaId' | 'positionSec' | 'message'> & { message: unknown },
  ) => void;
  /** 再生を失敗にして、利用者に文を出す */
  fail: (message: string) => void;
  /** プレイリストが更新されたとき。書き出しが終わるとENDLISTが付き、liveでなくなる */
  onLevelUpdated: (live: boolean) => void;
  /** 開始の計測（なければ何もしない） */
  trace: () => PlayTrace | undefined;
}

/**
 * hls.jsを作り、イベントをつなぐ（`loadSource`・`attachMedia`は呼び出し側）。
 *
 * @param HlsClass hls.jsのクラス（動的に読み込んだもの）
 * @param startOffsetSec 再生を始める位置（秒）
 * @param handlers hls.jsのイベントを受ける側の操作
 * @returns 作ったhls.jsのインスタンス
 */
export function createHls(HlsClass: typeof Hls, startOffsetSec: number, handlers: Handlers): Hls {
  const hls = new HlsClass(hlsConfig(startOffsetSec, readDebugFlag()));
  hls.on(HlsClass.Events.ERROR, (_event, data) => {
    if (!data.fatal) return;
    // 終わりの近くのエラーは、最後の断片の復号に失敗してendedが来なかったもの。見終わったものとして扱う
    if (handlers.nearEnd()) {
      console.info('終わりの近くのエラーを、再生の終わりとして扱う', data);
      handlers.finish();
      return;
    }
    const error = {
      source: 'hls.js' as const,
      type: data.type,
      details: data.details,
      // 実行時にはerrorのない知らせもある（型はError）
      message: (data.error as Error | undefined)?.message,
    };
    if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR) {
      handlers.handleMediaFailure({ ...error, recoverable: !isUnrecoverableDetails(data.details) });
      return;
    }
    console.warn('hls.jsの致命的なエラー', data);
    handlers.reportError({ ...error, action: 'fail' });
    handlers.fail(PLAYBACK_FAILED_MESSAGE);
  });
  hls.on(HlsClass.Events.MEDIA_ATTACHED, () => {
    handlers.trace()?.mark('映像の準備');
  });
  hls.on(HlsClass.Events.MANIFEST_LOADED, () => {
    handlers.trace()?.mark('プレイリスト');
  });
  hls.on(HlsClass.Events.LEVEL_LOADED, (_event, data) => {
    handlers.trace()?.note('断片数', data.details.fragments.length);
    handlers.trace()?.note('live', data.details.live ? 1 : 0);
  });
  hls.on(HlsClass.Events.FRAG_LOADING, (_event, data) => {
    handlers.trace()?.mark(data.frag.sn === 'initSegment' ? 'initの要求' : '最初の断片の要求');
  });
  hls.on(HlsClass.Events.FRAG_LOADED, (_event, data) => {
    handlers.trace()?.mark(data.frag.sn === 'initSegment' ? 'initの受信' : '最初の断片の受信');
  });
  hls.on(HlsClass.Events.FRAG_BUFFERED, () => {
    handlers.trace()?.mark('最初の断片を映像に渡した');
  });
  hls.on(HlsClass.Events.LEVEL_UPDATED, (_event, data) => {
    handlers.onLevelUpdated(data.details.live);
  });
  return hls;
}
