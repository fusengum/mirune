# syntax=docker/dockerfile:1
# IntelとAMDのGPUで、変換と再生の試し（docs/design/encoders.md §9）をするための道具のイメージ。
# Miruneを入れなくても、Dockerだけで動く（run.shが、GPUの機種に合わせてtargetを選んでbuildする）。
#   docker build --target intel -t mirune-gpu-check:intel .
# 入れる道具とバージョンは、Miruneのworkerのイメージ（deploy/worker/Dockerfile のintelとamd）と同じ。
# バージョンとSHA-256を変えるときは、両方のDockerfileを揃える（deploy/install/gpu-check.test.tsが食い違いを検出する）。

FROM ubuntu:24.04 AS intel
ENV TZ=Asia/Tokyo
ARG TSREPLACE_VERSION=0.22
ARG QSVENCC_VERSION=8.38
ADD --checksum=sha256:2178412e79478e348996570674d4a1f09c9ff4e329fd91f76797b0c4ad7818eb \
    https://github.com/rigaya/tsreplace/releases/download/${TSREPLACE_VERSION}/tsreplace_${TSREPLACE_VERSION}_amd64.deb \
    /tmp/tsreplace.deb
ADD --checksum=sha256:17920aad78520d32c4b3a847e3ce1adb8c0ad92e2342e16bd14fb854f86b9f67 \
    https://github.com/rigaya/QSVEnc/releases/download/${QSVENCC_VERSION}/qsvencc_${QSVENCC_VERSION}_amd64.deb \
    /tmp/qsvencc.deb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg clinfo \
    intel-media-va-driver-non-free libmfx-gen1.2 intel-opencl-icd vainfo \
    /tmp/tsreplace.deb /tmp/qsvencc.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/tsreplace.deb /tmp/qsvencc.deb
ENV CHECK_VENDOR=intel
WORKDIR /check

FROM ubuntu:24.04 AS amd
ENV TZ=Asia/Tokyo
ARG TSREPLACE_VERSION=0.22
ARG VCEENCC_VERSION=9.22
ADD --checksum=sha256:2178412e79478e348996570674d4a1f09c9ff4e329fd91f76797b0c4ad7818eb \
    https://github.com/rigaya/tsreplace/releases/download/${TSREPLACE_VERSION}/tsreplace_${TSREPLACE_VERSION}_amd64.deb \
    /tmp/tsreplace.deb
ADD --checksum=sha256:644eb1e98c1cb4392a68906f5f3fa194212f8b9743b0606ba5569a1e26325eee \
    https://github.com/rigaya/VCEEnc/releases/download/${VCEENCC_VERSION}/vceencc_${VCEENCC_VERSION}_amd64.deb \
    /tmp/vceencc.deb
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg clinfo \
    mesa-va-drivers mesa-opencl-icd vainfo \
    /tmp/tsreplace.deb /tmp/vceencc.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/tsreplace.deb /tmp/vceencc.deb
ENV CHECK_VENDOR=amd
WORKDIR /check
