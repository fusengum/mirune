#!/bin/sh
# guard の本体（POSIX sh）。2つのループを動かす：
#   - ディスクの作業（disk-task.sh）と、画面からの更新の作業（update-task.sh）を3秒ごとに、順に。画面のディスクの一覧の
#     待ち時間を数秒に収めるため（docs/design/disk-wizard.md §3.1、docs/design/release-update.md §7.1）
#   - 録画用のディスクの見張り（watch.sh）を60秒ごとに（docs/design/installer.md §17.4）
# ディスクと更新の作業は、見張りがホストの古い部品で休止している間も受け付ける。
# 試験のために差し替えられる環境変数：GUARD_DISK_INTERVAL・GUARD_WATCH_INTERVAL（秒）
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
(while :; do
  sh "$DIR/disk-task.sh" || true
  sh "$DIR/update-task.sh" || true
  sleep "${GUARD_DISK_INTERVAL:-3}"
done) &
while :; do sh "$DIR/watch.sh" || true; sleep "${GUARD_WATCH_INTERVAL:-60}"; done
