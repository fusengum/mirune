# syntax=docker/dockerfile:1
# workerのイメージ。変種はtargetで選ぶ（composeではMIRUNE_WORKER_FLAVOR）。
#   docker build -f deploy/worker/Dockerfile --target cpu -t mirune-worker:cpu .
# 変換用の道具：4変種ともtsreplaceを入れる（ソフトウェアの変換もtsreplaceの-eにffmpegを渡す）。nvidiaにはNVEncC、
# intelにはQSVEncC、amdにはVCEEncCを入れる（docs/design/encoders.md §4.2）。debはバージョンとSHA-256で固定する。
# QSVEncCとVCEEncCのSHA-256は、リリースの配布物に
# GitHubが付けた値（IntelとAMDのGPUでの動作は未確認）。
# intelとamdの変種は、GPUのデバイス（/dev/dri）をコンテナに渡して動かす（compose.intel.yml、compose.amd.yml）。
# 環境変数MIRUNE_WORKER_FLAVORに変種の名前を入れる（coordinatorがworkers.flavorに書く）。
# 設定と番組情報（DB）のバックアップにpostgresql-client（pg_dump、pg_restore）を3変種とも入れる。ubuntu:24.04は16系で、
# composeのpostgres:16と合う（pg_dumpはサーバーと同じかそれより新しいバージョンでなければ動かない）。
# 局ロゴを集めるmirakc-aribは、mirakcの公式イメージから持ち込む（3変種とも。ubuntu:24.04で動くことを確かめた：
# 依存はlibstdc++・libgcc_s・libcだけ）。バージョンは deploy/mirakc/Dockerfile のmirakcと揃える。
# CMの位置を調べる道具（dtvindex、chapter_exe、logoframe、join_logo_scp。いずれもtobitti0のリポジトリ、GPL）は、
# commitで固定したソースのtarballをSHA-256で確かめてビルドし、3変種とも入れる（docs/design/cm-detection.md §4.13）。
# ビルドに使ったソースとライセンスは /usr/local/share/mirune/third-party に一緒に入れる（THIRD_PARTY.md）。
# 放送画質の再生でffmpegの前に通すtsreadex（xtne6f、MIT。docs/design/playback.md §9.13）も、同じ段で同じ形でビルドする。

FROM node:22-bookworm-slim AS node

FROM mirakc/mirakc:3.4.92-debian@sha256:82de991086dd9beef7b27407c0f91c983d2d6d17323bdc6f1a71a196c7f57819 AS mirakc

FROM node AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/shared/package.json packages/shared/
# web-bmlが依存するcss（GitHubのtarball）の控え。pnpm-workspace.yamlのoverridesが指す
COPY deploy/vendor deploy/vendor
RUN --mount=type=cache,id=mirune-pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/worker apps/worker
RUN pnpm --filter @mirune/worker build
# チューナーPCのファイルの指紋（release.jsonのhashes.tunerPcと同じ求め方）。coordinatorが、チューナーPCの更新の要否を判定する
# （docs/design/release-update.md §10）。distの中に置くので、どの変種のイメージにも入る
COPY deploy/update/lib.sh /tmp/lib.sh
COPY deploy/mirakc deploy/mirakc
COPY deploy/tuner-pc deploy/tuner-pc
RUN . /tmp/lib.sh && paths_fingerprint . deploy/mirakc deploy/tuner-pc > apps/worker/dist/tuner-pc-hash

# CMの位置を調べる道具。実行時のffmpegのライブラリ（libavformat60など）は、変種のffmpegのパッケージと同じubuntu:24.04のものを使う
FROM ubuntu:24.04 AS cm-tools
ARG DTVINDEX_COMMIT=2fdbe1ba116b2ad6a018149716454635c7dfb7b9
ARG CHAPTER_EXE_COMMIT=266ff66f1052a684552a0a3e962b4b796862b8ac
ARG LOGOFRAME_COMMIT=8185bafc281e86d847d8084de53c7ae42acfb532
ARG JOIN_LOGO_SCP_COMMIT=4dce4aa71efb7b55764f8dbd2277e5e45df331dd
ARG TSREADEX_COMMIT=a82528ccb698fcd07b4da1bb2243e63d685c34a7
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates build-essential pkg-config \
    libavformat-dev libavcodec-dev libavutil-dev libswscale-dev libswresample-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
ADD --checksum=sha256:e32aed68069d71bbaacdb0a14e0ac201bc900a638081f7a87a31e136ce5f32a5 \
    https://codeload.github.com/tobitti0/dtvindex/tar.gz/${DTVINDEX_COMMIT} /src/dtvindex.tar.gz
ADD --checksum=sha256:a13f040544fa79ab5a6dcf0fdcd92d42445d035040e096e835782403dee8ca53 \
    https://codeload.github.com/tobitti0/chapter_exe/tar.gz/${CHAPTER_EXE_COMMIT} /src/chapter_exe.tar.gz
ADD --checksum=sha256:5c400ff0e883b286dc0204da70dc24bdbe80098d1fcb1e96d5906cf4156c81a3 \
    https://codeload.github.com/tobitti0/logoframe/tar.gz/${LOGOFRAME_COMMIT} /src/logoframe.tar.gz
ADD --checksum=sha256:303fb2fcb5051fd58342d556dc899ff152073c4ef13986fdd5a20ff05bcd182b \
    https://codeload.github.com/tobitti0/join_logo_scp/tar.gz/${JOIN_LOGO_SCP_COMMIT} /src/join_logo_scp.tar.gz
ADD --checksum=sha256:258311d70e734ddb98db6746267d4c11c841691c217f31986ef75706e66846d4 \
    https://codeload.github.com/xtne6f/tsreadex/tar.gz/${TSREADEX_COMMIT} /src/tsreadex.tar.gz
# chapter_exeへの直し（AACの壊れたパケットで録画全体を諦めない。patches/の頭に理由）
COPY deploy/worker/patches/ /src/patches/
# dtvindexは静的ライブラリ（chapter_exeとlogoframeが取り込む）とCLI。chapter_exe・logoframeはAviSynthなし、dtvindex経由で読む
RUN set -eux; \
    for name in dtvindex chapter_exe logoframe join_logo_scp tsreadex; do \
      mkdir "$name"; tar xzf "$name.tar.gz" -C "$name" --strip-components=1; \
    done; \
    patch -d chapter_exe -p1 --forward < /src/patches/chapter_exe-aac-errors.patch; \
    make -C dtvindex -j"$(nproc)"; \
    make -C dtvindex install; \
    make -C chapter_exe/src -j"$(nproc)" WITH_AVISYNTH=no WITH_DTVINDEX=yes DTVINDEX_DIR=/src/dtvindex; \
    make -C logoframe/src -j"$(nproc)" WITH_AVISYNTH=no WITH_DTVINDEX=yes DTVINDEX_DIR=/src/dtvindex; \
    make -C join_logo_scp/src -j"$(nproc)"; \
    make -C tsreadex -j"$(nproc)"; \
    mkdir -p /out/bin /out/share/join_logo_scp /out/share/mirune/third-party/src; \
    install -m 0755 dtvindex/build/dtvindex chapter_exe/src/chapter_exe logoframe/src/logoframe \
      join_logo_scp/src/join_logo_scp tsreadex/tsreadex /out/bin/; \
    strip /out/bin/*; \
    cp -r join_logo_scp/JL /out/share/join_logo_scp/JL; \
    for name in dtvindex chapter_exe logoframe join_logo_scp; do \
      cp "$name.tar.gz" /out/share/mirune/third-party/src/; \
      cp "$name/LICENSE" "/out/share/mirune/third-party/LICENSE.$name"; \
    done; \
    cp tsreadex.tar.gz /out/share/mirune/third-party/src/; \
    cp tsreadex/License.txt /out/share/mirune/third-party/LICENSE.tsreadex; \
    cp /src/patches/*.patch /out/share/mirune/third-party/src/
# Mirune自身のライセンスと、workerのバンドルに含まれる第三者のnpmパッケージのライセンス（scripts/third-party-licenses.mjs が作る）
COPY LICENSE THIRD_PARTY.md THIRD_PARTY_LICENSES.txt /out/share/mirune/third-party/

# 変種ごとの仕上げ。Node本体は公式イメージから取る（どのベースでも動く）

FROM ubuntu:24.04 AS cpu
ENV TZ=Asia/Tokyo
ENV MIRUNE_WORKER_FLAVOR=cpu
ARG TSREPLACE_VERSION=0.22
ADD --checksum=sha256:2178412e79478e348996570674d4a1f09c9ff4e329fd91f76797b0c4ad7818eb \
    https://github.com/rigaya/tsreplace/releases/download/${TSREPLACE_VERSION}/tsreplace_${TSREPLACE_VERSION}_amd64.deb \
    /tmp/tsreplace.deb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg postgresql-client /tmp/tsreplace.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/tsreplace.deb
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=mirakc /usr/local/bin/mirakc-arib /usr/local/bin/mirakc-arib
COPY --from=cm-tools /out/bin/ /usr/local/bin/
COPY --from=cm-tools /out/share/ /usr/local/share/
ENV MIRUNE_JL_DIR=/usr/local/share/join_logo_scp/JL
WORKDIR /app
COPY --from=build /repo/apps/worker/dist ./
# 画面に出すバージョン（docs/design/release-update.md §3.2）。変わってもほかの層のキャッシュを壊さないよう、末尾に置く
ARG MIRUNE_VERSION=dev
ENV MIRUNE_VERSION=$MIRUNE_VERSION
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
CMD ["node", "main.mjs"]

# IntelのGPU。iHD（VA-API）、libmfx-gen1.2（QSVの12世代以降の実装）、OpenCL（インターレース解除のbwdif）、vainfo（確認用）。
# libmfx1は8〜11世代のMedia SDK（docs/design/encoders.md §4.1）
FROM ubuntu:24.04 AS intel
ENV TZ=Asia/Tokyo
ENV MIRUNE_WORKER_FLAVOR=intel
ARG TSREPLACE_VERSION=0.22
ARG QSVENCC_VERSION=8.38
ADD --checksum=sha256:2178412e79478e348996570674d4a1f09c9ff4e329fd91f76797b0c4ad7818eb \
    https://github.com/rigaya/tsreplace/releases/download/${TSREPLACE_VERSION}/tsreplace_${TSREPLACE_VERSION}_amd64.deb \
    /tmp/tsreplace.deb
ADD --checksum=sha256:17920aad78520d32c4b3a847e3ce1adb8c0ad92e2342e16bd14fb854f86b9f67 \
    https://github.com/rigaya/QSVEnc/releases/download/${QSVENCC_VERSION}/qsvencc_${QSVENCC_VERSION}_amd64.deb \
    /tmp/qsvencc.deb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg postgresql-client \
    intel-media-va-driver-non-free libmfx-gen1.2 libmfx1 intel-opencl-icd vainfo \
    /tmp/tsreplace.deb /tmp/qsvencc.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/tsreplace.deb /tmp/qsvencc.deb
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=mirakc /usr/local/bin/mirakc-arib /usr/local/bin/mirakc-arib
COPY --from=cm-tools /out/bin/ /usr/local/bin/
COPY --from=cm-tools /out/share/ /usr/local/share/
ENV MIRUNE_JL_DIR=/usr/local/share/join_logo_scp/JL
WORKDIR /app
COPY --from=build /repo/apps/worker/dist ./
# 画面に出すバージョン（docs/design/release-update.md §3.2）。変わってもほかの層のキャッシュを壊さないよう、末尾に置く
ARG MIRUNE_VERSION=dev
ENV MIRUNE_VERSION=$MIRUNE_VERSION
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
CMD ["node", "main.mjs"]

# AMDのGPU。Mesaのva-driver（VA-API）、Mesaのrusticl（OpenCL。インターレース解除のbwdif）、vainfo（確認用）。
# LinuxのAMDはVA-APIで動かし、AMFは入れない（docs/design/encoders.md §4.3）。VCEEncCのdebはUbuntu 24.04以降が対象
FROM ubuntu:24.04 AS amd
ENV TZ=Asia/Tokyo
ENV MIRUNE_WORKER_FLAVOR=amd
ARG TSREPLACE_VERSION=0.22
ARG VCEENCC_VERSION=9.22
ADD --checksum=sha256:2178412e79478e348996570674d4a1f09c9ff4e329fd91f76797b0c4ad7818eb \
    https://github.com/rigaya/tsreplace/releases/download/${TSREPLACE_VERSION}/tsreplace_${TSREPLACE_VERSION}_amd64.deb \
    /tmp/tsreplace.deb
ADD --checksum=sha256:644eb1e98c1cb4392a68906f5f3fa194212f8b9743b0606ba5569a1e26325eee \
    https://github.com/rigaya/VCEEnc/releases/download/${VCEENCC_VERSION}/vceencc_${VCEENCC_VERSION}_amd64.deb \
    /tmp/vceencc.deb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg postgresql-client \
    mesa-va-drivers mesa-opencl-icd vainfo \
    /tmp/tsreplace.deb /tmp/vceencc.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/tsreplace.deb /tmp/vceencc.deb
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=mirakc /usr/local/bin/mirakc-arib /usr/local/bin/mirakc-arib
COPY --from=cm-tools /out/bin/ /usr/local/bin/
COPY --from=cm-tools /out/share/ /usr/local/share/
ENV MIRUNE_JL_DIR=/usr/local/share/join_logo_scp/JL
WORKDIR /app
COPY --from=build /repo/apps/worker/dist ./
# 画面に出すバージョン（docs/design/release-update.md §3.2）。変わってもほかの層のキャッシュを壊さないよう、末尾に置く
ARG MIRUNE_VERSION=dev
ENV MIRUNE_VERSION=$MIRUNE_VERSION
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
CMD ["node", "main.mjs"]

# 再生のffmpegに6.1以降が要るのでubuntu:24.04にする。CUDAのドライバーはランタイムがホストから渡す
FROM ubuntu:24.04 AS nvidia
ENV TZ=Asia/Tokyo
ENV MIRUNE_WORKER_FLAVOR=nvidia
ENV NVIDIA_VISIBLE_DEVICES=all
# videoがないとNVENC / NVDECが使えない
ENV NVIDIA_DRIVER_CAPABILITIES=compute,video,utility
ARG TSREPLACE_VERSION=0.22
ARG NVENCC_VERSION=9.40
# rigayaのreleaseの配布物。SHA-256で固定する
ADD --checksum=sha256:2178412e79478e348996570674d4a1f09c9ff4e329fd91f76797b0c4ad7818eb \
    https://github.com/rigaya/tsreplace/releases/download/${TSREPLACE_VERSION}/tsreplace_${TSREPLACE_VERSION}_amd64.deb \
    /tmp/tsreplace.deb
ADD --checksum=sha256:df2e6f8e520d9fa3c1262d249e4fe7cc582144d260239f95c9af59c195a82b25 \
    https://github.com/rigaya/NVEnc/releases/download/${NVENCC_VERSION}/nvencc_${NVENCC_VERSION}_amd64.deb \
    /tmp/nvencc.deb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg postgresql-client /tmp/tsreplace.deb /tmp/nvencc.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/tsreplace.deb /tmp/nvencc.deb
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=mirakc /usr/local/bin/mirakc-arib /usr/local/bin/mirakc-arib
COPY --from=cm-tools /out/bin/ /usr/local/bin/
COPY --from=cm-tools /out/share/ /usr/local/share/
ENV MIRUNE_JL_DIR=/usr/local/share/join_logo_scp/JL
WORKDIR /app
COPY --from=build /repo/apps/worker/dist ./
# 画面に出すバージョン（docs/design/release-update.md §3.2）。変わってもほかの層のキャッシュを壊さないよう、末尾に置く
ARG MIRUNE_VERSION=dev
ENV MIRUNE_VERSION=$MIRUNE_VERSION
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
CMD ["node", "main.mjs"]
