/*
 * 応答のContent-Lengthを戻す（docs/design/playback.md §12）。`node -r`で、Next.jsのstandaloneのserver.jsより先に読む。
 *
 * Next.js 16.4.5以降は、route handlerが返したResponseから`content-length`・`content-encoding`・`transfer-encoding`を
 * 外して送る（転送したfetchの圧縮の枠組みを直した副作用。vercel/next.js #101120）。そのため、長さの分かるファイル
 * （再生の初期化ファイルと断片、ダウンロード）も`Transfer-Encoding: chunked`で送られ、Content-Lengthがなかった。
 * webは`lib/file-response.ts`で同じ値を`x-mirune-content-length`にも添えるので、ここでNodeの応答に書く段で
 * `content-length`へ戻す。開発（`next dev`）ではこの前処理を通らないので、`x-mirune-content-length`のまま届く（害はない）。
 */
'use strict';
const http = require('node:http');

const HINT = 'x-mirune-content-length';

const isHint = (name) => typeof name === 'string' && name.toLowerCase() === HINT;
const single = (value) => (Array.isArray(value) ? value[0] : value);

/** このServerResponseの、ヘッダーを書く口（setHeader・appendHeader）を包み、印のヘッダーをcontent-lengthにする */
function patchResponse(res) {
  const setHeader = res.setHeader;
  res.setHeader = function (name, value) {
    if (isHint(name)) return setHeader.call(this, 'content-length', single(value));
    return setHeader.call(this, name, value);
  };
  const appendHeader = res.appendHeader;
  if (typeof appendHeader === 'function') {
    res.appendHeader = function (name, value) {
      if (isHint(name)) return setHeader.call(this, 'content-length', single(value));
      return appendHeader.call(this, name, value);
    };
  }
  return res;
}

/** createServerに渡された要求の受け手を包み、応答ごとにpatchResponseを当てる */
function wrapListener(listener) {
  return function (req, res) {
    patchResponse(res);
    return listener.call(this, req, res);
  };
}

const original = http.createServer;
http.createServer = function createServer(...args) {
  const index = args.findIndex((arg) => typeof arg === 'function');
  if (index >= 0) args[index] = wrapListener(args[index]);
  return original.apply(this, args);
};

module.exports = { HINT, patchResponse, wrapListener };
