#!/usr/bin/env bash
# mirakcのOpenAPI（GET /api/docs）を、Miruneが固定しているmirakcのイメージから取り、
# src/mirakc/openapi.jsonに書く。mirakcの版を上げたときに実行し、続けて`pnpm run mirakc:types`で型を作り直す。
# 要るもの：docker、curl、node。イメージはdeploy/mirakc/Dockerfileの最初の`FROM mirakc/mirakc`から読む。
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
image="$(awk '/^FROM mirakc\/mirakc/ { print $2; exit }' "$root/deploy/mirakc/Dockerfile")"
out="$root/packages/shared/src/mirakc/openapi.json"
work="$(mktemp -d)"
name="mirune-openapi-$$"
port="${MIRAKC_OPENAPI_PORT:-40772}"

cleanup() {
  docker stop "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# 受信機のない最小の設定で起動する（/api/docsは設定に依らない）
printf 'server:\n  addrs:\n    - http: 0.0.0.0:40772\n' >"$work/config.yml"
docker run -d --rm --name "$name" -p "127.0.0.1:$port:40772" \
  -v "$work/config.yml:/etc/mirakc/config.yml:ro" "$image" >/dev/null

for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$port/api/docs" -o "$work/openapi.json" 2>/dev/null; then break; fi
  sleep 1
done
node -e '
  const fs = require("node:fs");
  const [from, to] = process.argv.slice(1);
  fs.writeFileSync(to, JSON.stringify(JSON.parse(fs.readFileSync(from, "utf8")), null, 2) + "\n");
' "$work/openapi.json" "$out"
echo "$image -> $out"
