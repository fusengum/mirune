/**
 * Service Workerのソース（`/sw.js`として配る。`app/sw.js/route.ts`）。
 *
 * キャッシュするのは「画面の殻」（`/_next/static/`の、中身が変わるとファイル名も変わるscript・CSS・フォント）と
 * 「番組表」の画面のみ。映像の断片、API（再生・ダウンロード・サムネイル・状態）、番組表以外の画面はキャッシュしない。
 * 番組表の画面は、つながるときは常にサーバーから取り、つながらないときだけ前回の分を出す。
 * ホーム（`/`。ホーム画面のアイコンが開く）は控えないが、つながらないときは前回の番組表を出す（docs/design/home.md §5）。
 *
 * 中身のJSをTypeScriptの文字列として持つのは、`public/`に置くとstandaloneのイメージに入れる手順が増えるため。
 * 文字列の中では、バッククォートと`${`を使わない（単体テストがvmで動かして挙動を確かめる）。
 *
 * @see docs/design/pwa.md §4
 * @module
 */

/** キャッシュの作り方を変えたら上げる。古いバージョンのキャッシュは有効化のときに削除される */
export const SW_VERSION = 'v1';

/** Service Workerとして配るJavaScriptのソース（文字列） */
export const SERVICE_WORKER_SOURCE = `'use strict';
var VERSION = '${SW_VERSION}';
var STATIC_CACHE = 'mirune-static-' + VERSION;
var PAGE_CACHE = 'mirune-pages-' + VERSION;
var MAX_STATIC = 300;
var MAX_PAGES = 8;

var OFFLINE_HTML =
  '<!doctype html><html lang="ja"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>接続できません - Mirune</title>' +
  '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
  'background:#eef1f5;color:#1a1d23;font-family:"Hiragino Sans","Yu Gothic UI",Meiryo,system-ui,sans-serif}' +
  'main{max-width:28em;margin:16px;padding:24px;border-radius:10px;background:#fff}' +
  'h1{margin:0 0 12px;font-size:20px}p{margin:0 0 16px;font-size:15px;line-height:1.7;color:#3d4553}' +
  'button{min-height:44px;padding:0 24px;border:0;border-radius:6px;background:#2563eb;color:#fff;' +
  'font-size:15px;font-weight:700;cursor:pointer}</style></head><body><main>' +
  '<h1>接続できません</h1>' +
  '<p>Miruneのサーバーに接続できませんでした。サーバーと同じネットワークに接続しているか確認してから、もう一度お試しください。</p>' +
  '<button type="button" onclick="location.reload()">再読み込み</button>' +
  '</main></body></html>';

/**
 * 要求の扱いを決める。
 *  static：画面の殻。キャッシュを先に見る
 *  guide：番組表の画面。サーバーを先に見て、つながらないときだけキャッシュ
 *  home  ：ホームの画面。控えないが、つながらないときは前回の番組表を出す
 *  page  ：ほかの画面。キャッシュせず、つながらないときだけ案内を出す
 *  bypass：何もしない（ブラウザにそのまま任せる）
 */
function classify(request) {
  if (request.method !== 'GET') return 'bypass';
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return 'bypass';
  // 映像の断片やダウンロードは範囲を指定して取りにくる。キャッシュに入れない
  if (request.headers.has('range')) return 'bypass';
  var path = url.pathname;
  if (path.indexOf('/api/') === 0) return 'bypass';
  if (path.indexOf('/_next/static/') === 0) return 'static';
  if (request.mode === 'navigate') {
    if (path === '/guide') return 'guide';
    // ホーム画面のアイコンは / （ホーム）を開く。ホームには人ごとの続きの位置が入るので控えない
    if (path === '/') return 'home';
    return 'page';
  }
  return 'bypass';
}

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  });
}

function trim(cache, max) {
  return cache.keys().then(function (keys) {
    var extra = keys.slice(0, Math.max(0, keys.length - max));
    return Promise.all(extra.map(function (key) { return cache.delete(key); }));
  });
}

function cacheFirst(request) {
  return caches.open(STATIC_CACHE).then(function (cache) {
    return cache.match(request).then(function (hit) {
      if (hit) return hit;
      return fetch(request).then(function (response) {
        if (response.ok) {
          return cache.put(request, response.clone()).then(function () {
            return trim(cache, MAX_STATIC);
          }).then(function () { return response; });
        }
        return response;
      });
    });
  });
}

/** 前回の番組表。同じ日・種別があればそれ、なければいちばん新しく取った番組表 */
function lastGuide(cache, request) {
  return cache.match(request).then(function (hit) {
    if (hit) return hit;
    return cache.keys().then(function (keys) {
      var last = keys[keys.length - 1];
      return last ? cache.match(last) : undefined;
    });
  });
}

function isHtml(response) {
  var type = response.headers.get('content-type') || '';
  return type.indexOf('text/html') === 0;
}

function guidePage(request) {
  return caches.open(PAGE_CACHE).then(function (cache) {
    return fetch(request).then(function (response) {
      // 取れた番組表を控える（ログイン前の案内・転送・エラーは控えない）
      if (response.ok && !response.redirected && isHtml(response)) {
        return cache.put(request, response.clone()).then(function () {
          return trim(cache, MAX_PAGES);
        }).then(function () { return response; });
      }
      if (response.status >= 500) {
        return lastGuide(cache, request).then(function (hit) { return hit || response; });
      }
      return response;
    }).catch(function () {
      return lastGuide(cache, request).then(function (hit) { return hit || offlineResponse(); });
    });
  });
}

/** ホーム。取れればそのまま（控えない）。つながらない・サーバーが不調なら前回の番組表、なければ案内 */
function homePage(request) {
  return caches.open(PAGE_CACHE).then(function (cache) {
    return fetch(request).then(function (response) {
      if (response.status >= 500) {
        return lastGuide(cache, request).then(function (hit) { return hit || response; });
      }
      return response;
    }).catch(function () {
      return lastGuide(cache, request).then(function (hit) { return hit || offlineResponse(); });
    });
  });
}

function otherPage(request) {
  return fetch(request).catch(function () { return offlineResponse(); });
}

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.filter(function (name) {
        return name.indexOf('mirune-') === 0 && name !== STATIC_CACHE && name !== PAGE_CACHE;
      }).map(function (name) { return caches.delete(name); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var kind = classify(event.request);
  if (kind === 'static') event.respondWith(cacheFirst(event.request));
  else if (kind === 'guide') event.respondWith(guidePage(event.request));
  else if (kind === 'home') event.respondWith(homePage(event.request));
  else if (kind === 'page') event.respondWith(otherPage(event.request));
});
`;
