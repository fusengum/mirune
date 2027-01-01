# syntax=docker/dockerfile:1
# webとdb-migrateが使うイメージ。build contextはリポジトリのroot。
#   docker build -f deploy/web/Dockerfile -t mirune-web .

FROM node:22-bookworm-slim AS base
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

# 字幕の字体。再配布されているTTFを、commit固定のURLとSHA-256で取得し、fontToolsでwoff2に包み直す
# （apps/web/scripts/caption-font/fetch.mjsと同じ手順。URLとSHA-256はfetch.mjsと合わせる。THIRD_PARTY.md）
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS caption-font
ADD --checksum=sha256:417d40cea344a42a422af35af9460891456fb794d9f7bbafe632549c4457ebda \
    https://raw.githubusercontent.com/AISMIRIN/captu/048c4eb4cd2b4cd85cdc17bd53a3d31725bd1468/docker/assets/fonts/rounded-mplus-1m-arib.ttf \
    /tmp/font.ttf
COPY apps/web/scripts/caption-font/requirements.txt apps/web/scripts/caption-font/convert.py /opt/caption-font/
RUN pip install --no-cache-dir --require-hashes -r /opt/caption-font/requirements.txt \
 && mkdir /out \
 && python /opt/caption-font/convert.py /tmp/font.ttf /out/rounded-mplus-1m-arib.woff2

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
COPY --from=caption-font /out/rounded-mplus-1m-arib.woff2 apps/web/src/fonts/
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @mirune/shared build:migrate \
 && pnpm --filter @mirune/web build
# Windows側のファイルの指紋（release.jsonのhashes.windowsHostと同じ求め方）。設定の「バージョンと更新」が、
# Windowsの更新の要否を判定する（docs/design/release-update.md §11）
COPY deploy/update/lib.sh /tmp/lib.sh
COPY deploy/windows deploy/windows
RUN . /tmp/lib.sh && paths_fingerprint . deploy/windows > /tmp/windows-host-hash

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV TZ=Asia/Tokyo
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
# 前に置いたプロキシとの長い接続（Next.jsの既定は5秒。server-timeouts.cjsと同じ値）
ENV KEEP_ALIVE_TIMEOUT=130000
WORKDIR /app
# Next.jsのstandalone（モノレポのrootからたどるので apps/web/server.js になる）
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
# db-migrateが使う、マイグレーションと初期値投入
COPY --from=build --chown=node:node /repo/packages/shared/dist/migrate ./migrate
# HTTPの時間の設定（keepAliveTimeout 130秒、requestTimeout 0）と、Next.jsが外すContent-Lengthを戻す前処理。
# server.jsより先に読む
COPY --chown=node:node deploy/web/server-timeouts.cjs ./server-timeouts.cjs
COPY --chown=node:node deploy/web/server-content-length.cjs ./server-content-length.cjs
# 「設定」の「ライセンス」の画面が読む、Mirune自身のライセンスと第三者のライセンス（THIRD_PARTY_LICENSES.txtは
# scripts/third-party-licenses.mjs が作る。THIRD_PARTY.mdは、イメージに入れる道具の一覧）
COPY --chown=node:node LICENSE THIRD_PARTY.md THIRD_PARTY_LICENSES.txt /usr/local/share/mirune/third-party/
ENV MIRUNE_LICENSES_DIR=/usr/local/share/mirune/third-party
COPY --from=build /tmp/windows-host-hash /usr/local/share/mirune/windows-host-hash
# 「Miruneの更新」の画面に出す、インストール済みのバージョンの変更の内容（apps/web/src/lib/installed-notes.ts）
COPY --chown=node:node CHANGELOG.md /usr/local/share/mirune/CHANGELOG.md
# 画面に出すバージョン（docs/design/release-update.md §3.2）。変わってもほかの層のキャッシュを壊さないよう、末尾に置く
ARG MIRUNE_VERSION=dev
ENV MIRUNE_VERSION=$MIRUNE_VERSION
# このイメージの入力の指紋。更新のコマンドが、同じなら作り直さない（deploy/update/lib.sh）。末尾に置き、変わってもほかの層のキャッシュを壊さない
ARG MIRUNE_BUILD_HASH=
LABEL mirune.build-hash=$MIRUNE_BUILD_HASH
USER node
EXPOSE 3000
CMD ["node", "-r", "./server-timeouts.cjs", "-r", "./server-content-length.cjs", "apps/web/server.js"]
