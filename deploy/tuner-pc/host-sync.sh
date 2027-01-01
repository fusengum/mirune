#!/bin/sh
# Proxmoxのホストで、チューナーPCのLXCを起動し、LXCの中のデバイスをホストに揃える（docs/design/tuner-pc-setup.md §4.6）。
# mirune-tuner-sync.serviceが、ホストの起動とチューナーのデバイスの追加で実行する。出力はjournalに残る。
# リポジトリを削除しても動作するように、インストーラーが /usr/local/lib/mirune-tuner/ にコピーする（POSIX sh）。
# 試験のために差し替えられる環境変数：MIRUNE_TUNER_DATA_DIR、MIRUNE_SYNC_WAIT（秒）、INSTALL_DEV_ROOT。
set -eu

HOST_FILE=${MIRUNE_TUNER_DATA_DIR:-/var/lib/mirune-tuner}/host.env
CT_NAME=mirune-tuner
WAIT=${MIRUNE_SYNC_WAIT:-120}
DEV_ROOT=${INSTALL_DEV_ROOT-}

fail() {
  echo "エラー：$1" >&2
  exit 1
}

# $1=鍵。状態ファイルの値
host_get() {
  sed -n "s/^$1=//p" "$HOST_FILE" 2>/dev/null | head -n 1
}

CTID=$(host_get CTID)
[ -n "$CTID" ] || fail "$HOST_FILE にコンテナの番号がない。"
DEVS=$(host_get DEVS)

# 番号が別のコンテナに使われていることがあるので、ホスト名とタグも確かめてから操作する
conf=$(pct config "$CTID" </dev/null) || fail "コンテナ（番号$CTID）の設定を読み取れない。"
{ printf '%s\n' "$conf" | grep -qx "hostname: $CT_NAME" &&
  printf '%s\n' "$conf" | sed -n 's/^tags: *//p' | tr ';, ' '\n\n\n' | grep -qx "$CT_NAME"; } ||
  fail "番号$CTID のコンテナは、ホスト名かタグが $CT_NAME ではないため、操作しない。"

# まだ作成されていないデバイスを出す
missing() {
  for _e in $DEVS; do
    _p=${_e#*:}
    [ -e "$DEV_ROOT$_p" ] || printf ' %s' "$_p"
  done
}

waited=0
while lost=$(missing) && [ -n "$lost" ]; do
  [ "$waited" -lt "$WAIT" ] || fail "${WAIT}秒待っても、デバイスが揃わない：$lost"
  sleep 1
  waited=$((waited + 1))
done

if ! pct status "$CTID" </dev/null | grep -q running; then
  echo "コンテナ（番号$CTID）を起動する。"
  exec pct start "$CTID" </dev/null
fi

# コンテナに入れないことと、デバイスの番号の違いを区別する（入れないだけでは再起動しない）
pct exec "$CTID" -- true </dev/null || fail "コンテナ（番号$CTID）の中でコマンドを実行できない。"
for e in $DEVS; do
  p=${e#*:}
  outside=$(stat -c %t:%T "$DEV_ROOT$p")
  inside=$(pct exec "$CTID" -- stat -c %t:%T "$p" </dev/null 2>/dev/null || true)
  if [ "$outside" != "$inside" ]; then
    echo "$p の番号が、ホスト（$outside）とコンテナの中（${inside:-なし}）で異なるため、コンテナ（番号$CTID）を再起動する。"
    exec pct reboot "$CTID" </dev/null
  fi
done
