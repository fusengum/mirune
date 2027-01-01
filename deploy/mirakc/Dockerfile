# syntax=docker/dockerfile:1
# mirakc A（全録）と B（予約・視聴）で共通のイメージ。linux/amd64。build context はリポジトリの root。
#   docker build --platform linux/amd64 -f deploy/mirakc/Dockerfile -t mirune-mirakc .
#
# 公式イメージには B-CAS の復号器がないので、libaribb25（arib-b25-stream-test）と pcscd を足す。
# pcscd はこのコンテナの中で動かす。ホストの pcscd のソケットを渡す方式は、
# プロトコルの版が合わず動かなかった。
# pcsc-tools（pcsc_scan）は、初期設定の「カードリーダーの確認」でリーダーとカードの有無を見るのに使う（card-reader.sh）。
# jq は、entrypoint が記録（data-file）を検査するのに使う（壊れた記録で全局の録画が止まらないように）。
# mirakc は 3.4.92-debian を index の digest で固定している。

# 復号器が、同じカードを使うほかの処理を止めないようにする小さな包み（deploy/mirakc/b25-select.c。docs/design/paid-channels-remote-card.md §3.7）。
# 実行の段（mirakcのイメージ。Debian 13）と同じDebian 13で作る
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS b25select
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev libpcsclite-dev \
 && rm -rf /var/lib/apt/lists/*
COPY deploy/mirakc/b25-select.c deploy/mirakc/b25-select-test.c /src/
RUN gcc -shared -fPIC -O2 -Wall -Wextra -Werror -o /b25-select.so /src/b25-select.c -I/usr/include/PCSC -lpcsclite \
 # 作り物のpcscで、送信の失敗のつなぎ直しを確かめる（通らなければイメージを作らない）
 && gcc -shared -fPIC -Wall -Wextra -Werror -DFAKE_PCSC -o /tmp/libfakepcsc.so /src/b25-select-test.c -I/usr/include/PCSC \
 && gcc -Wall -Wextra -Werror -o /tmp/b25-select-test /src/b25-select-test.c -I/usr/include/PCSC -L/tmp -lfakepcsc -Wl,-rpath,/tmp \
 && LD_PRELOAD=/b25-select.so /tmp/b25-select-test \
 && rm -f /tmp/libfakepcsc.so /tmp/b25-select-test

FROM mirakc/mirakc:3.4.92-debian@sha256:82de991086dd9beef7b27407c0f91c983d2d6d17323bdc6f1a71a196c7f57819

ARG LIBARIBB25_VERSION=0.2.10
# tsukumijima/libaribb25 の release。配布物の SHA-256 で固定する
ADD --checksum=sha256:324dc3a3517f0945e95f06bb9ad00f00ba97ec95f6eb2746a9b84326c67f651c \
    https://github.com/tsukumijima/libaribb25/releases/download/v${LIBARIBB25_VERSION}/libaribb25_${LIBARIBB25_VERSION}_amd64.deb \
    /tmp/libaribb25.deb

# libaribb25のライセンス（Apache-2.0）とNOTICE、元の実装の作者の条件を書いたREADME。CM解析の道具と同じ置き場に入れる
# （debにはライセンスの文書が入っていない。THIRD_PARTY.md）。同じタグのファイルを、SHA-256で固定する
ADD --checksum=sha256:88e6a09d8fd18ead9fb13b31cbdf71e97a1007a4b3fcdf2844a96e0406dd2a3e \
    https://raw.githubusercontent.com/tsukumijima/libaribb25/v${LIBARIBB25_VERSION}/LICENSE \
    /usr/local/share/mirune/third-party/LICENSE.libaribb25
ADD --checksum=sha256:871664632396b91a14ba8447a0696ef60947a5f45c3a26daf4d7ee5013e811d2 \
    https://raw.githubusercontent.com/tsukumijima/libaribb25/v${LIBARIBB25_VERSION}/NOTICE \
    /usr/local/share/mirune/third-party/NOTICE.libaribb25
ADD --checksum=sha256:a55ff5c37fda3b9502f8d352ff2c74f2d52f265b44aa7b6cd9cbdfff28621cdf \
    https://raw.githubusercontent.com/tsukumijima/libaribb25/v${LIBARIBB25_VERSION}/README.md \
    /usr/local/share/mirune/third-party/README.libaribb25.md

# このマシンのチューナーの受信コマンド（recisdb。kazuki0824/recisdb-rs、GPL-3.0）と、チューナーの一覧とチャンネルの
# スキャン（ISDBScanner。tsukumijima/ISDBScanner、MIT。PyInstallerの単体の実行ファイル）。docs/design/isdb-scanner.md §1。
# どちらもリリースの配布物を、GitHubが付けたSHA-256で固定する
ARG RECISDB_VERSION=1.3.2
ADD --checksum=sha256:d12bf7a790fa48f7f9f23c8073436d51b01da0a9aa13ad85687613bab0401699 \
    https://github.com/kazuki0824/recisdb-rs/releases/download/${RECISDB_VERSION}/recisdb_${RECISDB_VERSION}-1_amd64.deb \
    /tmp/recisdb.deb
ARG ISDB_SCANNER_VERSION=1.3.3
ADD --checksum=sha256:ef524db8b0e421017b59a3a6c7babf73a0fb904b51f2a1517c43b3321b2a7d06 \
    https://github.com/tsukumijima/ISDBScanner/releases/download/v${ISDB_SCANNER_VERSION}/isdb-scanner \
    /usr/local/bin/isdb-scanner
ADD --checksum=sha256:cafaa1fb1de63c83d858e67c84648800eed16a208fc56fa67bc30353fa061c39 \
    https://raw.githubusercontent.com/tsukumijima/ISDBScanner/v${ISDB_SCANNER_VERSION}/License.txt \
    /usr/local/share/mirune/third-party/LICENSE.isdb-scanner

RUN apt-get update \
 && apt-get install -y --no-install-recommends pcscd pcsc-tools libccid libpcsclite1 jq /tmp/libaribb25.deb /tmp/recisdb.deb \
 && dpkg-deb -x /tmp/recisdb.deb /tmp/recisdb-files \
 && cp /tmp/recisdb-files/usr/share/doc/recisdb/copyright /usr/local/share/mirune/third-party/LICENSE.recisdb \
 && rm -rf /var/lib/apt/lists/* /tmp/libaribb25.deb /tmp/recisdb.deb /tmp/recisdb-files \
 && chmod 0755 /usr/local/bin/isdb-scanner \
 && chmod 0644 /usr/local/share/mirune/third-party/LICENSE.isdb-scanner /usr/local/share/mirune/third-party/LICENSE.recisdb \
    /usr/local/share/mirune/third-party/LICENSE.libaribb25 /usr/local/share/mirune/third-party/NOTICE.libaribb25 \
    /usr/local/share/mirune/third-party/README.libaribb25.md \
 && mkdir -p /usr/local/lib/mirune \
 && mv /usr/bin/arib-b25-stream-test /usr/local/lib/mirune/arib-b25-stream-test

# 復号器の包み（選んだカードリーダーを使わせる）。本物と同じ名前で置く
COPY --from=b25select /b25-select.so /usr/local/lib/mirune/b25-select.so
COPY deploy/mirakc/b25-wrapper.sh /usr/bin/arib-b25-stream-test

# ネットワーク越しのチューナーの受信コマンド
COPY deploy/mirakc/remote-stream.sh /usr/local/bin/mirune-remote-stream
# Bの番組情報のジョブのcommand（docs/design/epg-sources.md §2.2）
COPY deploy/mirakc/collect-eits.sh /usr/local/bin/mirune-collect-eits
# A・Bの局の確かめのジョブのcommand。局が1つもない結果を出さず、前回の局を使い直させる
COPY deploy/mirakc/scan-services.sh /usr/local/bin/mirune-scan-services

COPY deploy/mirakc/lib.sh /usr/local/lib/mirune/lib.sh
COPY deploy/mirakc/card-reader.sh /usr/local/lib/mirune/card-reader.sh
COPY deploy/mirakc/contract-check.sh /usr/local/lib/mirune/contract-check.sh
COPY deploy/mirakc/redecode.sh /usr/local/lib/mirune/redecode.sh
COPY deploy/mirakc/shards.sh /usr/local/lib/mirune/shards.sh
COPY deploy/mirakc/scan.sh /usr/local/lib/mirune/scan.sh
# このマシンのチューナーの受信コマンド（mirakcのtunersのcommand）。局の表の書き方をrecisdbの書き方に直して渡す
COPY deploy/mirakc/tune.sh /usr/local/bin/mirune-tune
COPY deploy/mirakc/entrypoint.sh /usr/local/bin/mirune-entrypoint
# healthcheck（composeが呼ぶ）。チューナー別のmirakcの形ならチューナー別のmirakcごとのポートを確かめる
COPY deploy/mirakc/healthcheck.sh /usr/local/bin/mirune-healthcheck

# このイメージの入力（deploy/mirakc/の中身）の指紋。更新のコマンドが、動いているBのイメージと今の中身が同じかを見て、
# 同じならBを作り直さない（deploy/update/lib.sh mirakc_build_hash）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
ENV TZ=Asia/Tokyo
# 設定・EPG・リングの計画はボリュームに置く（compose の mirakc-a、mirakc-b）。B は PCSCD=0 で pcscd を起こさない
VOLUME ["/var/lib/mirakc"]
EXPOSE 40772 40780-40899
ENV RUST_LOG=info
ENTRYPOINT ["/usr/local/bin/mirune-entrypoint"]
