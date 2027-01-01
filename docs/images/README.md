# docs/images

READMEなどの文書で使う画像。

| ファイル | 中身 |
| --- | --- |
| `readme-header.svg` | READMEの見出し画像（1280×320）。アイコン、アプリ名「Mirune」、一文「レコーダーの全録体験を、PCでも。」。飾りは番組表のセル（ジャンルの色）と、選んでいる番組の黄色の枠を図形にしたもの。番組の映像は使っていない |
| `readme-header.png`、`readme-header@2x.png` | 上のSVGを1280×320と2560×640のPNGにしたもの |

- 色はアプリのトークン（`apps/web/src/styles/tokens.css`）。アイコンの絵はアプリのアイコンと同じ（`docs/design/pwa.md` §3）
- 背景を塗った角丸の画像なので、READMEのライトとダークのどちらでも読める

## 文字（フォント）

画像の文字は輪郭（パス）にして焼き込んである。閲覧する側のフォントには頼らず、フォントのファイルはリポジトリに入れていない。

| 文字 | フォント | 入手元 | ライセンス |
| --- | --- | --- | --- |
| Mirune | Inter Bold（3.19） | https://github.com/rsms/inter | SIL Open Font License 1.1 |
| 一文 | Noto Sans JP Medium（2.004） | https://fonts.google.com/noto/specimen/Noto+Sans+JP | SIL Open Font License 1.1 |

作り直すときは、同じフォントで文字を輪郭にする（日本語は字詰め`palt`を当てる）。
