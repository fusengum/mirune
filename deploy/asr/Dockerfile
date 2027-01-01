# syntax=docker/dockerfile:1
# mirune-asr：音声の文字起こしとテロップの読み取りのHTTPサービス（docs/design/transcript-search.md §7.1・§8）。
#   docker build -f deploy/asr/Dockerfile --target cpu  -t mirune-asr:cpu  deploy/asr
#   docker build -f deploy/asr/Dockerfile --target cuda -t mirune-asr:cuda deploy/asr
# 2種：cuda（NVIDIAのGPUのある環境。CUDA 12のcuBLAS・cuDNN 9.1などをpipの配布物で入れ、OCRはonnxruntime-gpu）とcpu（そのほか。OCRはonnxruntimeのCPU）。
# 依存の版はrequirements*.txtにハッシュつきで固定する（作り直すときは requirements*.in から uv pip compile --universal --generate-hashes）。
# モデルはイメージに入れない。asrが初めて起動したとき、帯域を絞って取得する（fetch-model.sh、model.lock、ocr.lock）。

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS base
ENV TZ=Asia/Tokyo \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    ASR_MODEL_DIR=/var/lib/mirune/asr-models \
    MALLOC_ARENA_MAX=2
# MALLOC_ARENA_MAX：要求ごとに新しいスレッドで動くため、glibcのarenaが増え、モデルを下ろしてもメモリが返らずに上限（4GB）に届くため
# curlはモデルの取得（fetch-model.sh）に使う
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/mirune-asr
EXPOSE 9200
ENTRYPOINT ["python", "/opt/mirune-asr/server.py"]

FROM base AS cpu
COPY requirements.txt ./
RUN pip install --require-hashes -r requirements.txt
COPY server.py yomi.py telop_features.py telop_rules.py telop_judge.py fetch-model.sh model.lock ocr.lock ./
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH

FROM base AS cuda
# Pascal（float16が使えない）でも動くよう、型の既定はint8_float32（server.py）。CUDAのドライバーはホストのものを使う
ENV NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    LD_LIBRARY_PATH=/usr/local/lib/python3.12/site-packages/nvidia/cublas/lib:/usr/local/lib/python3.12/site-packages/nvidia/cudnn/lib:/usr/local/lib/python3.12/site-packages/nvidia/cuda_runtime/lib:/usr/local/lib/python3.12/site-packages/nvidia/cufft/lib:/usr/local/lib/python3.12/site-packages/nvidia/curand/lib:/usr/local/lib/python3.12/site-packages/nvidia/cuda_nvrtc/lib:/usr/local/lib/python3.12/site-packages/nvidia/nvjitlink/lib
COPY requirements-cuda.txt ./
# onnxruntime-gpuはonnxruntime（CPU）と同じ名前の中身なので、faster-whisperの依存で後者を引かないよう--no-depsで入れる（requirements-cuda.inを参照）
RUN pip install --require-hashes --no-deps -r requirements-cuda.txt
COPY server.py yomi.py telop_features.py telop_rules.py telop_judge.py fetch-model.sh model.lock ocr.lock ./
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
