# 普通のサーバーとして待ち受ける（設計）

Miruneは、普通のWebサーバーとしてLANの1つの口で待ち受ける。Tailscaleは利用者の識別に使用しない。開ける経路はLANとTailscaleのみである（§8.2）。手順は`docs/runbook/install.md`（6）。

## 0. 決定事項

1. Tailscaleのヘッダーは利用者の識別に使用しない。
2. Miruneは1つの口で待ち受ける。待ち受けの既定はLAN。インストールしたら、LANから`http://<サーバーのアドレス>:8730/`ですぐ開ける。既定のポートは**8730**（3000・8080・8000・8888・80・443、7000、7700、5510、8096、32400、8123、5000・5001、8006、9000・9443、40772・40773と重ならず、Linuxが外向きの接続に一時的に使用する範囲（32768〜60999）の外にあるため）。
3. 待ち受けるアドレスは、LAN（既定）か127.0.0.1（このマシンとtailscale serveからのみ）を選択できる。
4. 接続方法は2つ：LANのhttp（PWAは使用できない）と、tailscale serve（HTTPS。PWAが使用できる。インストーラーが設定まで行える）。
5. ログインはない。ユーザーは管理者と標準ユーザーに分かれる（`users.md` §20）。
6. tailscale serveを選択したときは、インストーラーがTailscaleのログインを補助する（Windowsはボタン、Linuxはログインのアドレスと2次元コード）。

| 項目 | 決定 |
| --- | --- |
| 口 | webの口は1つ（コンテナの3000。§1） |
| 待ち受け | composeの`ports`は`${MIRUNE_HTTP_ADDRESS:-0.0.0.0}:${MIRUNE_HTTP_PORT:-8730}:3000`（§2） |
| 変え方 | インストーラーの質問（LANから開くか、ポート）と`.env`。設定画面では変更しない（§2.2） |
| 長い接続 | webの`keepAliveTimeout`を130秒、`requestTimeout`を0（`deploy/web/server-timeouts.cjs`と`KEEP_ALIVE_TIMEOUT`。§11） |
| Tailscale | ヘッダーは読まない。tailscale serveは「HTTPSを付けて開く道」としてインストーラーと手順書に置く（§3） |
| 利用者 | ユーザーごとに`users`の行を持ち、端末のCookieで区別する（§4、`users.md`） |
| 画像の最適化 | 使用しない（`next.config.ts`の`images.unoptimized`）。`/_next/image`もProxyの対象に含める（§8） |
| 別のサイトからの要求 | `src/proxy.ts`（Next.jsのProxy）で、状態を変更する要求を`Sec-Fetch-Site`、なければ`Origin`、なければ`Referer`で、同じ出どころのもののみ通す（§8.1） |
| 開ける名前（DNSの付け替えの守りを含む） | 同じ`src/proxy.ts`で、LANとTailscaleの名前・アドレスのみを通す（§8.2） |
| インストーラー | 待ち受けるアドレス（LAN／127.0.0.1）・ポート（8730、ふさがっていれば空きを提案）・tailscale serveを設定するかを質問する（§10） |
| 更新 | 口が変わり、tailscale serveが前の口に向いていれば、更新のコマンドが新しい口に変更する（§12） |

### 0.1 LANとTailscaleのみに限定する

自前のリバースプロキシでの公開はセキュリティを担保できず、録画のサーバーは第三者の標的になりやすい。そのため、自分だけが接続できることを担保できるTailscaleとLANのみに限定し、リバースプロキシ・自分のドメイン・トンネル・ルーターのポート転送での公開は、標準の機能ではできないようにする。判定と、防げない範囲は§8.2。

## 1. 口を1つにする

- 利用者のヘッダーを読まないので、tailscale serveの口とほかの口を区別する理由（ヘッダーの偽装）がない。tailscale serveも同じ口へ転送する。
- ヘッダーを読むコードがあると、LANから口に到達した要求に、ブラウザが付与した`Tailscale-User-Login`がそのまま含まれ、誰でも任意の利用者になれる。そのため、ヘッダーから利用者を決めるコードは置かない。
- 接続元のアドレスによる制限は行わない。Dockerの転送（docker-proxy、rootless、WSL2）で接続元のアドレスが変わる構成があり、確実に有効である保証がない。
- `relative-urls.test.ts`は、絶対URLを作成しないことを監視する。保護のファイル（Hostと比較するだけのもの）は対象外にする。

## 2. 待ち受け

### 2.1 compose

```yaml
web:
  ports:
    - '${MIRUNE_HTTP_ADDRESS:-0.0.0.0}:${MIRUNE_HTTP_PORT:-8730}:3000'
```

- コンテナの中は`0.0.0.0:3000`。worker（`MIRUNE_WEB_URL: http://web:3000`）は`/api/health`をここへ要求する。
- `0.0.0.0`はこのマシンのすべてのIPv4のアドレス（LAN、127.0.0.1、Tailscaleなど）で待ち受ける。LANに公開しないときは`MIRUNE_HTTP_ADDRESS=127.0.0.1`（このマシンと、その中のtailscale serveからのみ到達できる）。特定のアドレス（例 `192.0.2.10`）も指定できる。
- mirakc A/B（40772・40773）、Postgres、Redisは127.0.0.1か公開しない。

### 2.2 変え方

| 方法 | 内容 |
| --- | --- |
| インストーラー | 質問「LANのほかの端末から、ブラウザで開けるようにしますか？」（`LAN_ACCESS`、既定yes。noなら127.0.0.1）と「画面のポート」（`HTTP_PORT`、既定8730）。`--set`と`--reconfigure`でも変更できる |
| `.env` | `MIRUNE_HTTP_ADDRESS`、`MIRUNE_HTTP_PORT`。変更したら`docker compose up -d --no-deps web`（webのみを再作成する。全録は停止しない）か`./update/update.sh` |
| 設定画面 | 変更しない。webのコンテナは自分の口を再作成できない（Dockerを操作する権限を付与しない）。設定を誤ったときに画面に戻れなくなる |

### 2.3 配置パターン

webは録画サーバーにのみ存在するため、一体・分離・複数チューナーPC・変換マシン追加（パターン1〜6）のいずれでも同様に動作する。チューナーPCと変換マシンには何も追加しない。Windows（WSL2）の本体は§10.2。

## 3. Tailscaleの扱い

- 利用者の識別には使用しない。ヘッダー（`Tailscale-User-Login`など）は読まない（§1）。例外は、インターネットへの公開（Tailscale Funnel）を断るための`Tailscale-Funnel-Request`のみ（§8.2）。試験で「付けても何も変わらない」ことを監視する（`proxy.test.ts`）。
- tailscale serveは、HTTPSを付けて外部からも安全に開ける経路である。PWAのインストールに必要なHTTPSも、これで取得できる。インストーラー（Linux・Windows）は、選択したときに`tailscale serve --bg --https=443 http://127.0.0.1:<ポート>`を設定する（§10）。
- tailscale serveが付与する名前（`<マシン名>.<tailnet>.ts.net`）は、開いたときの名前の確認（§8.2）で通す。
- 画面の言葉に「Tailscaleに接続した状態で」のようなログインの前提の文は表示しない（`ui-wording.test.ts`）。

## 4. 利用者

ユーザーごとの記録の分け方、選択の画面、PIN、管理者と標準ユーザーは`docs/design/users.md`のとおり。

### 4.1 ユーザーの区別

ユーザーは`users`の行で、端末ごとに選択した人をCookie（`mirune-viewer`）に記憶する（`users.md` §3）。

## 5. 既存のデータの移し方（マイグレーション0022）

`0022_household_user.sql`は、利用者の行を1つに統合し、`users.is_admin`を削除する。ユーザーを分けるときの移行は`users.md` §12のとおり。

## 6. 画面

- 設定「マシンと保存先」のマシン・保存先の編集は、管理者に表示する。
- 設定「アクセス」（`/settings/access`。目次の「詳しい設定」の最後）に、「受信の設定の手入力」のカードを置く（`tuner-command.md`）。
- 画面の区分と、標準ユーザーへの表示は`users.md` §20.6のとおり。

## 7. 管理者と標準ユーザー

設定の変更とユーザーの管理は管理者のみで、サーバーで確かめる（`users.md` §20）。

## 8. ログインのない画面の守り

ログインのないLANのサーバーでは、LANの中の端末で開いた別のサイト（インターネットのページ）が、ブラウザを使用してMiruneに要求を送信できる。Next.jsのProxy（`apps/web/src/proxy.ts`。Next.js 16の`middleware`の後継で、Node.jsのランタイム）で、すべての要求（組み立て済みの静的なファイル`/_next/static`を除く）の前に確認する。画像の最適化（`/_next/image`）は使用しない設定（`images.unoptimized`）にし、Proxyの対象に含める（対象の外に置くと、`/_next/image?url=/api/thumbnails/<番号>`でProxyを通さずにサムネイルが返される経路になりうる）。判定は副作用のない関数（`lib/request-guard.ts`）にして単体テストで確認する。

### 8.1 別のサイトからの変更（CSRF）

- 対象：GET・HEAD・OPTIONS以外（POST、PUT、PATCH、DELETE）。ページもAPIも。
- `Sec-Fetch-Site`があれば、`same-origin`か`none`のみ通す（`same-site`も拒否する）。
- `Sec-Fetch-Site`がない古いブラウザ（古いSafariなど）では、`Origin`（なければ`Referer`）のホスト（ポートを含む）が`Host`か`X-Forwarded-Host`と同じときのみ通す。`Origin: null`は拒否する。
- どれもなければ通す（curlや管理コマンド。ブラウザは別のサイトからの要求に、少なくともいずれかを付与する）。
- 拒否するときは403`{ "error": "cross_site" }`。
- ダウンロード（GET）は、`Sec-Fetch-Site`が別のサイトなら拒否する（`isCrossSite`。別のサイトに埋め込まれて、録画のHDDと回線を使用されないように）。
- `X-Forwarded-Host`は比較にのみ使用し、URLを組み立てない。

### 8.2 LANとTailscaleからのみ開ける（DNSの付け替えの守りを含む）

開いたときの名前は、LANとTailscaleのものに限定する（§0.1）。判定は`lib/request-guard.ts`の`checkAddress`で、次の名前のどれかが下の一覧になければ断る。

| 確認するもの | 断ることになる開き方 |
| --- | --- |
| `Host` | 自分のドメイン、トンネル、ルーターのポート転送（グローバルのIPアドレスやダイナミックDNSの名前）、DNSの付け替え（DNS rebinding） |
| `X-Forwarded-Host`（複数あればすべて） | `Host`を転送先に書き換えるリバースプロキシ（Caddyなど。元の名前を`X-Forwarded-Host`に残す） |
| 同じサイトからの要求（`Sec-Fetch-Site: same-origin`）の`Origin`、なければ`Referer` | `X-Forwarded-Host`も付けないリバースプロキシ（nginxの既定など）。ブラウザが開いている名前が残る。別のサイトのリンクから開いたときの`Referer`では断らない |
| `Tailscale-Funnel-Request`（あれば断る） | Tailscale Funnel（インターネットへの公開）。`*.ts.net`の名前のままなので、Tailscaleが付ける印で判定する。tailscale serve（tailnetの中）には付かず、外から付けてもTailscaleが取り除く |

- **通す名前**：プライベートのIPアドレス（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`127.0.0.0/8`、Tailscaleの`100.64.0.0/10`、IPv6の`fc00::/7`（Tailscaleを含む）・`fe80::/10`・`::1`）、点のない名前（`localhost`、`mirune`など）、`*.localhost`、`*.local`（mDNS）、`*.lan`、`*.home.arpa`、`*.internal`、`*.ts.net`（tailscale serve）。名前は、いずれも外部の第三者が行き先を決定できないものである。ポートは確認しない。
- 名前を設定で追加することはできない。LANの中のDNSで自分のドメインをMiruneに割り当てている場合と、LANでグローバルのIPアドレスを使用している場合も開けない。
- 接続元のアドレスは確認しない（§1）。
- `Host`がない要求は通す（ブラウザは必ず付与する）。
- 断るときは421（Misdirected Request）と、ですます調の短いページ（`hostRefusedPage`）。

**防げない範囲**：標準の設定での公開を防ぐもので、次のような意図した回避は防げない。

- ソースの改造。
- 元の名前の情報（`Host`、`X-Forwarded-Host`、`Origin`、`Referer`、`Tailscale-Funnel-Request`）を、すべて消すか書き換えるプロキシ。`Sec-Fetch-Site`を消すプロキシでは`Referer`を確認しないため、画面の表示（GET）は通る場合がある（変更の要求は§8.1で断る）。
- TCPのまま転送する方法（FunnelやserveのTCPの転送、SSHの転送など）で、LANやTailscaleの名前で開くもの。

### 8.3 そのほか

- 表示の好みのCookie（通常／イマーシブ、番組表の範囲）には`Secure`を付与しない（httpのLANで使用できるように）。
- 絶対URLは作成しない。URLはすべてオリジンからの相対（`relative-urls.test.ts`が監視する）。どのアドレス・http・httpsでも同様に動作する。
- サブパス（`https://example.com/mirune/`）では動作しない。

## 10. インストーラー

### 10.1 Linux

- 質問：
  - `LAN_ACCESS`「LANのほかの端末（PC、スマホ、テレビ）から、ブラウザで開けるようにしますか？」既定yes。noなら`MIRUNE_HTTP_ADDRESS=127.0.0.1`。
  - `HTTP_PORT`「画面のポート」既定8730。前提の確認で、8730がふさがっていて指定もなければ、8731〜8740の空きを既定に提案する。回答したポートがふさがっていれば中止する。Mirune自身のwebが使用しているときは、ふさがっているとみなさない。ポートの競合は、どのアドレスの待ち受けとも照合する（LANのすべてのアドレスで待ち受けるため）。
  - `TAILSCALE_SERVE`「tailscale serveを設定して、TailscaleにつないだPCやスマホからHTTPSで開けるようにしますか？」tailscaleのコマンドがあるときのみ。既定は、ログイン済みならyes、未ログインならno。コマンドがなければ質問せず、導入方法を手順書3.7で案内する（自動では導入しない）。
- Tailscaleは前提の確認で必須にしない（なければ「情報」）。
- tailscale serveを選択し、未ログインなら、最後の段で`tailscale up`（`sudo`）を実行し、出力のログインのアドレスをそのまま表示し、`qrencode`があれば`qrencode -t ANSIUTF8`で2次元コードを添える。「ログインの完了待ちです…」と表示し、`tailscale status --json`の`BackendState`が`Running`になるまで待つ（最長10分）。時間切れ・失敗なら、tailscale serveを省略し、あとで実行するコマンドを案内する（インストールは完了、終了コード2）。
- tailnetのHTTPS証明書が無効（`CertDomains`が空）なら、`tailscale serve`を試さずに、Tailscaleの管理画面でMagicDNSとHTTPS証明書を有効にするよう案内する（手順書3.7）。
- 終わりの案内：LANなら「LANのPC・スマホのブラウザで http://<LANのアドレス>:8730/ を開くと、初期設定が始まります。」（`ip -4 route get`、なければ`hostname -I`。取得できなければ`<このマシンのアドレス>`）。127.0.0.1のみなら、tailscale serveを設定するよう案内。ログインがないこと、アクセスできるのはLANとTailscaleからのみであること。tailscale serveを設定したときは`https://<名前>/`（PWAとしてインストールできる）。
- 動作確認：`http://127.0.0.1:<ポート>/api/health`。
- アンインストール：Miruneが向けたtailscale serve（`127.0.0.1:<MIRUNE_HTTP_PORT>`）を解除する。

### 10.2 Windows（WSL2）

- 前提の確認のTailscaleは任意（なくても中止しない）。「HTTPSで開く設定（任意）」を選択したときのみ、tailscale serveを設定する。向け先は`http://127.0.0.1:<ポート>`、ポートの既定は8730（`distro/prepare.sh`が`.env`の`MIRUNE_HTTP_PORT`を読み込む）。
- 画面（`gui.ps1`）：選択していてTailscaleが未ログインなら「次へ」を無効にして「Tailscaleにログイン」のボタンを表示する。選択すると`tailscale login`を開始し、ログインのアドレスをブラウザで開き、画面にもリンクで表示する。2秒ごとに`BackendState`を確認し、`Running`でHTTPS証明書も有効なら自動で次へ進む（最長10分）。証明書が無効なら案内を表示する。
- 文字のみのインストーラー（`bootstrap.ps1`）：`-TailscaleServe`で設定する。`-Yes`なしなら質問する。
- WSL2（NAT）では、distroの中で0.0.0.0に待ち受けても、到達できるのはWindows側の`localhost`（ローカルホスト転送）のみで、LANのほかの端末からは到達できない。到達させるには、Windows側の`netsh interface portproxy`とファイアウォールの許可（またはミラーモードとHyper-Vのファイアウォールの許可）が必要である。どちらも実機で確認していないため、**インストーラーに入れない**。案内は「このPCのブラウザで http://localhost:8730/」と、tailscale serveを設定したときの`https://<名前>/`。LANのほかの端末から開く方法は手順書に「未確認」として記載する。

### 10.3 `.env`

| 項目 | 既定 | 意味 |
| --- | --- | --- |
| `MIRUNE_HTTP_ADDRESS` | `0.0.0.0` | 待ち受けるアドレス。LANに公開しないなら`127.0.0.1`。インストーラーは既定値のときは記述しない |
| `MIRUNE_HTTP_PORT` | `8730` | ポート。インストーラーは既定値のときは記述しない |

## 11. HTTPSと長い接続

- Miruneの待ち受けはhttpのみ。HTTPSは前に配置するもの（tailscale serve）が担う。
- PWAのインストールとService Workerは、HTTPS（か`localhost`）でないと動作しない。LANのhttpで開くと、画面と再生は動作するが、PWAとしてはインストールできず、接続できないときの代替の画面（`pwa.md`）も表示されない。手順書に2つの接続方法の違いを記載する。
- webの時間：`next start`の既定（Nodeの`keepAliveTimeout`5秒）のままプロキシを接続すると、プロキシが閉じられた接続に送信し、`upstream prematurely closed`が発生しやすい。そのため、`keepAliveTimeout`130秒、`requestTimeout`0（要求の受信に上限なし。遅い回線のロゴのデータの読み込み）、`headersTimeout`131秒にする。Next.jsのstandaloneは`server.js`の中でHTTPのサーバーを作成するので、`node -r ./server-timeouts.cjs apps/web/server.js`で`http.createServer`をラップして設定し、`KEEP_ALIVE_TIMEOUT=130000`も渡す（`deploy/web/Dockerfile`）。応答の待機には上限がない（数時間のダウンロード）。
- **Content-Lengthを戻す**：Next.js 16.4.5以降は、route handlerのResponseから`content-length`・`content-encoding`・`transfer-encoding`を削除して送信する（vercel/next.js #101120）。そのままでは、再生の断片やダウンロードのような長さが判明しているファイルも`Transfer-Encoding: chunked`になり、HEADやRangeの応答にも長さが付かない。webは`lib/file-response.ts`で同じ値を`x-mirune-content-length`にも添え、`deploy/web/server-content-length.cjs`（`node -r`。`server-timeouts.cjs`と同じ仕組み）がNodeの応答に書き込む段階で`content-length`に復元する（`docs/design/playback.md` §12）。
- `X-Forwarded-*`でURLを組み立てない（§8.3）。`X-Forwarded-Proto`はユーザーを覚えるCookie（`users.md`）に`Secure`を付与するかの判定、`X-Forwarded-Host`は別のサイトの判定と、開いたときの名前の確認（§8.2）にのみ使用する。

## 12. 更新（既存の環境）

更新のコマンド（`./update/update.sh`）は、webの口が変わったとき（再作成する前後の`docker port <web> 3000/tcp`を比較する）に、次を行う。

- 「画面の口が変わりました（127.0.0.1:3000 → 0.0.0.0:8730）。」のように変化と、LANからの開き方を表示する。
- `tailscale serve status`が前のポートに向いていれば、`tailscale serve --bg --https=443 http://127.0.0.1:<ポート>`で新しい口に変更する（そのまま実行し、失敗すればsudoで実行する。sudoはパスワードを入力できる端末のときのみ）。変更したら同じ`https://<名前>/`で開ける。変更できなければ、実行するコマンドを提示して警告する（更新は完了）。httpsの443・パス`/`以外の向け先は変更しない。
- webの再作成では全録は停止しない。

## 13. 試験

| 試験 | ファイル |
| --- | --- |
| 判定（別のサイトの変更、Origin・Referer、LANとTailscaleの名前のみを通すこと、プロキシとFunnelを断ること） | `apps/web/src/lib/request-guard.test.ts` |
| PINの部品（ハッシュ、HTTPSの判定、戻り先、間違いの回数の制限） | `apps/web/src/lib/auth.test.ts` |
| Proxyの通し（Tailscaleのヘッダーを付けても変わらない、別のサイトの変更は403、LANとTailscale以外の名前・プロキシ・Funnelは421、管理者だけの設定は403） | `apps/web/src/proxy.test.ts` |
| ユーザーごとの値 | `apps/web/src/lib/db.integration.test.ts` |
| マイグレーション0022 | `packages/shared/src/db/household-migration.integration.test.ts` |
| 初期設定ウィザード（完了後は409） | `apps/web/src/lib/setup-api.integration.test.ts`、`setup.integration.test.ts`、`setup-view.test.ts` |
| 管理コマンド | `apps/worker/src/cli/*.test.ts` |
| インストーラー（LANの質問、ポートの空きの提案、`.env`の書き方、Tailscaleのログインの補助、証明書の案内） | `deploy/install/*.test.ts`（`install-network.test.ts`）、`deploy/windows/tests/lib.Tests.ps1` |
| 更新（口が変わったときのtailscale serveの向け先） | `deploy/update/update.test.ts` |
| 画面の言葉（ログインにTailscaleを使用する文が表示されない） | `apps/web/src/lib/ui-wording.test.ts` |
| 相対のURL | `apps/web/src/lib/relative-urls.test.ts` |

### 13.1 確認した事項

- Proxyの応答のLocationを相対のパスで返すと、Next.jsが500にする。絶対のURLを渡すと、同じホストならNext.jsがパスのみに変換する。

## 14. 未確認事項

- Linuxの実機で、LANの別の端末から8730に到達できること、ファイアウォール（ufwなど）を有効にしている環境での扱い。
- 本物の`tailscale up`・`tailscale login`の出力の形、Windowsの`tailscale login`が自分でブラウザを開くか（GUIもアドレスを開くので、2つ開く場合がある）、`sudo`の下の`tailscale up`の時間切れ。
- WindowsのGUI（WPF）の「Tailscaleにログイン」のボタンと自動で次へ進む動作（Windowsの実機で未確認。構文と解析、Pesterの試験のみ）。
- Windows（WSL2）で、LANのほかの端末から開く設定（portproxyとファイアウォール、またはミラーモード）。

## 15. 確認事項

決定は§0と§10のとおり。
