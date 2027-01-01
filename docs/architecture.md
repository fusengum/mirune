# アーキテクチャ

Miruneの構成と、リポジトリのディレクトリを記載する。開発の手順は[開発ガイド](development.md)、設計の詳細は[設計](design/)を参照する。

## 構成

```mermaid
flowchart LR
  subgraph tuner["チューナーPC"]
    T[チューナー] --> MK[Mirakurun / mirakc]
  end
  subgraph server["録画サーバー（Docker Compose）"]
    subgraph A["mirakc A（全録。チューナー別のmirakc）"]
      A1["mirakc<br/>チューナー1"]
      A2["mirakc<br/>チューナー2"]
      AN["…"]
    end
    B["mirakc B<br/>予約録画・視聴・EPG収集"]
    W["worker<br/>coordinator / encoder / streamer"]
    WEB["web<br/>Next.js"]
    PG[(PostgreSQL)]
    R[(Redis / BullMQ)]
    HDD[("HDD<br/>リングバッファ・変換済み・予約録画")]
  end
  MK --> A1
  MK --> A2
  MK --> B
  A1 -- "SSE（録画の終了）" --> W
  A2 -- "SSE（録画の終了）" --> W
  A1 --> HDD
  A2 --> HDD
  B -- "SSE（予約録画）" --> W
  B --> HDD
  W -- "tsreplace + NVEncC" --> HDD
  W <--> R
  W --> PG
  WEB <--> PG
  WEB <--> R
  PX["tailscale serve<br/>（任意：HTTPSを付ける）"] --> WEB
  U[ブラウザ] -- "LAN（http）" --> WEB
  U -- "https" --> PX
```

| コンポーネント                     | 役割                                                                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| mirakc A                           | 全録。局ごとのリングバッファへのタイムシフト録画。受信時のB25デコード（pcscd）。全録用のチューナー1本ごとにmirakcを1つ起動し、設定を変更したときは、変更したチューナーのmirakcのみを再起動する（ほかのチューナーの局の全録は停止しない） |
| mirakc B                           | 予約録画（予約録画のDRを保存先に書き込む）、予約・視聴用のチューナーの管理、全録していない局のEPG収集                                                                                                                                      |
| worker（coordinator）              | mirakc A・BのSSEの購読、予約の同期、ジョブの投入（BullMQ）、EPGの取り込み、保持ポリシーの適用、通知、mirakcの設定ファイルの生成                                                                                                        |
| worker（encoder）                  | 録画の切り出しと、tsreplace＋NVEncCによる映像ストリームのHEVCへの置き換え。DRのコピー。CM解析（join_logo_scp）                                                                                                                         |
| worker（streamer）                 | 再生用のトランスコード（HLS／fMP4）                                                                                                                                                                                                    |
| web                                | Next.js（App Router）。UI、API、HLSの配信                                                                                                                                                                                              |
| PostgreSQL                         | 番組、メディア、設定、ジョブの履歴（Drizzle）                                                                                                                                                                                          |
| Redis                              | ジョブキュー（BullMQ）、ロック、ワーカーの設定                                                                                                                                                                                         |
| tailscale serve | 任意。HTTPSの終端（PWAのインストールと外部からの利用に使用する）。利用者の識別には使用しない。リバースプロキシでの公開には対応しない                                                                                                                                                   |

字幕はaribb24.js、データ放送はweb-bmlで表示する。webは、既定でLANの`0.0.0.0:8730`で待ち受ける（`.env`の`MIRUNE_HTTP_ADDRESS`で`127.0.0.1`にも変更できる）。

## ディレクトリ

| ディレクトリ               | 内容                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `apps/web`                 | Next.js（UI、API Route、HLSの配信）                                                                           |
| `apps/worker`              | ワーカー（`MIRUNE_ROLES`でcoordinator／encoder／streamerを切り替え）、管理CLI（`mirune admin`）               |
| `apps/worker/src/adapters` | 外部コマンド・API（mirakc、tsreplace、NVEncC、ffmpeg、CM解析のツール）のアダプター                              |
| `packages/shared`          | DBスキーマとマイグレーション、ドメインの純粋関数、mirakcの設定の生成、キューとペイロードの型（zod）、環境変数 |
| `deploy`                   | Docker Compose、Dockerfile、インストーラー、更新、初期化                                                      |
| `docs`                     | 設計、開発ガイド、手順書                                                                                      |
