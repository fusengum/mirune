/**
 * webのルートの時間の計測。
 *
 * 受けてから返し終わるまでを段階ごとのミリ秒にして、ログとServer-Timingヘッダーに出す。
 * ブラウザは自分が測った時間（要求から受信まで）と並べて、遅れがサーバーの中か、経路（帯域・待ち）かを見分ける。
 * 時計は渡せる（単体テスト用）。個人を特定する値（利用者名、アドレス、パス）は入れない。
 *
 * @module
 */

/** 1回の要求の時間の計測器 */
export interface RouteTimer {
  /** 前のマーカーからここまでを、この名前の段階として数える */
  lap: (name: string) => void;
  /** Server-Timingヘッダーの値（`auth;dur=3, db;dur=12, total;dur=20`） */
  serverTiming: () => string;
  /** 返し終えたときに、1行のログにする */
  done: (extra?: Record<string, string | number | boolean>) => void;
}

/**
 * 要求の時間の計測を始める。
 *
 * @param route - ログに出すルートの名前
 * @param now - 現在の時刻（ミリ秒）を返す関数。単体テストで差し替える
 * @param log - 1行のログを出す関数
 * @returns 計測器
 */
export function startTimer(
  route: string,
  now: () => number = () => performance.now(),
  log: (line: string) => void = (line) => {
    console.info(line);
  },
): RouteTimer {
  const startedAt = now();
  let last = startedAt;
  const laps: [string, number][] = [];
  return {
    lap: (name) => {
      const at = now();
      laps.push([name, Math.round(at - last)]);
      last = at;
    },
    serverTiming: () =>
      [...laps, ['total', Math.round(last - startedAt)] as [string, number]]
        .map(([name, ms]) => `${name};dur=${ms}`)
        .join(', '),
    done: (extra = {}) => {
      log(
        JSON.stringify({
          msg: 'webの経路の時間',
          route,
          totalMs: Math.round(now() - startedAt),
          laps: Object.fromEntries(laps),
          ...extra,
        }),
      );
    },
  };
}

/**
 * 本体を流しながらバイト数を数え、流し終えたとき（または途中で止まったとき）に1度だけ知らせる。
 *
 * @param body - 流す本体
 * @param onEnd - 流し終えたとき、または途中で止まったときに1度だけ呼ぶ。`completed`は最後まで流せたか
 * @returns 数えながら流す本体
 */
export function countBody(
  body: ReadableStream<Uint8Array>,
  onEnd: (result: { bytes: number; completed: boolean }) => void,
): ReadableStream<Uint8Array> {
  let bytes = 0;
  let reported = false;
  const report = (completed: boolean) => {
    if (reported) return;
    reported = true;
    onEnd({ bytes, completed });
  };
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        report(true);
        controller.close();
        return;
      }
      bytes += value.byteLength;
      controller.enqueue(value);
    },
    async cancel(reason) {
      report(false);
      await reader.cancel(reason);
    },
  });
}

/**
 * ログに添える、端末とブラウザの短いラベル（`iPhone OS 18_7 Safari/18.7`のように）。個人を特定しない範囲で、
 * 再生の経路のログから「どの端末のどの再生の仕組みか」を見分けるため
 * （ネイティブのHLSはUser-Agentにブラウザの名前を含まないので、`AppleCoreMedia`もブラウザの名前として拾う）
 *
 * @param userAgent - User-Agentヘッダーの値。ないときはnull
 * @returns 端末とブラウザのラベル。ヘッダーがないときは`unknown`
 */
export function userAgentTag(userAgent: string | null): string {
  if (userAgent === null || userAgent === '') return 'unknown';
  const device =
    /\b(iPhone OS [\d_]+|CPU OS [\d_]+|Android [\d.]+|Windows NT [\d.]+|Mac OS X [\d_]+|CrOS|Linux)\b/.exec(
      userAgent,
    )?.[1] ?? 'other';
  const browser =
    /\b(Edg|OPR|CriOS|FxiOS|Chrome|Firefox|Version|AppleCoreMedia)\/([\d.]+)/.exec(userAgent) ??
    null;
  const name =
    browser === null
      ? /\bSafari\//.test(userAgent)
        ? 'Safari'
        : 'other'
      : `${browser[1] === 'Version' ? 'Safari' : browser[1]}/${browser[2]}`;
  return `${device} ${name}`;
}
