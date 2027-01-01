/*
 * webのHTTPの時間の設定（docs/design/plain-server.md §11）。`node -r`で、Next.jsのstandaloneのserver.jsより先に読む。
 * 前に置いたプロキシ（nginx、Caddy、tailscale serveなど）との接続を、こちらが先に閉じないようにする。
 * - keepAliveTimeout 130秒：nginxの既定60秒、Caddyの2分より長く（短いとnginxが`upstream prematurely closed`になる）
 * - requestTimeout 0：要求の受け取りに上限を付けない（16 MBのロゴのデータの読み込みが遅い回線でも切れない）
 * - headersTimeout 131秒：keepAliveTimeoutより長く（再利用した接続の最初の要求を誤って切らない）
 */
'use strict';
const http = require('node:http');

const KEEP_ALIVE_MS = 130_000;
const original = http.createServer;

http.createServer = function createServer(...args) {
  const server = original.apply(this, args);
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 1_000;
  server.requestTimeout = 0;
  return server;
};
