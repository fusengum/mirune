# syntax=docker/dockerfile:1
# guard：録画用のディスクの見張り（docs/design/installer.md §17.4）と、画面からのディスクの追加の作業
# （docs/design/disk-wizard.md §3）、画面からの更新の作業（docs/design/release-update.md §7.1）。コンテキストはリポジトリのルート（deploy/lib/disks.sh を共用するため）。
#   docker build -f deploy/storage/Dockerfile -t mirune-guard .
# watch.shが使う docker（CLI。ソケットはcomposeで渡す）、curl、GNU date（コンテナの起動時刻の読み取り）と、
# ディスクの作業と更新の実行役の特権コンテナが使う nsenter（util-linux-misc）を入れる。データベースは postgres のコンテナの
# psql を docker exec で使うので、psql は入れない。ベースはdigestで固定する。
FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab
RUN apk add --no-cache docker-cli curl coreutils util-linux-misc
COPY deploy/storage/watch.sh deploy/storage/disk-task.sh deploy/storage/disk-run.sh deploy/storage/disk-op.sh \
  deploy/storage/update-task.sh deploy/storage/update-run.sh /opt/mirune/
COPY deploy/lib/disks.sh /opt/mirune/disks.sh
COPY deploy/storage/guard.sh /opt/mirune/guard.sh
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
CMD ["sh", "/opt/mirune/guard.sh"]
