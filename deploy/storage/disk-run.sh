#!/bin/sh
# 使い捨ての特権コンテナの中（docs/design/disk-wizard.md §3.2）。POSIX sh。
# guard（disk-task.sh）が docker run --privileged --pid=host --network=none で起動する。
# ホストのマウントの名前空間に入り、deploy/lib/disks.sh と disk-op.sh をつなげてホストの sh に標準入力で渡す
# （ホストの名前空間からは、このコンテナのファイルが見えないため）。引数と DISK_* の環境変数はそのまま渡す。
set -eu
cat /opt/mirune/disks.sh /opt/mirune/disk-op.sh |
  exec nsenter -t 1 -m -u -i -- env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin sh -s -- "$@"
