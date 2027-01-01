# LAN越しのカードリーダー（廃止）

**この方式には対応していません。** usbipの通信には暗号と認証がないため、LAN越しにカードリーダーを共有する方式は使用しません（設計 `docs/design/tuner-pc-decode.md` §5）。復号は、チューナーのあるマシンで行います。

- 録画サーバーのチューナーは、録画サーバーに接続したカードリーダーで復号します（`docs/runbook/install.md` の3.6）。
- チューナーPCのチューナーは、チューナーPCに接続したカードリーダーで復号します（`docs/design/tuner-pc-setup.md`）。

## 使用していた環境の移行

1. カードリーダーを、チューナーPCか録画サーバーに接続します。カードを移すまで、復号できません。
2. 録画サーバーで `./deploy/install/install.sh --regenerate-compose` を実行します。待機のサービス（`mirune-card-usbip.service`）、`vhci-hcd`の読み込みの設定（`/etc/modules-load.d/mirune-usbip.conf`）、接続の設定（データの置き場所の`mirakc-a/card-remote.*`）を削除します。接続中のリーダーは切断してから削除します。導入したusbipのツール（パッケージ）は削除しません。更新のコマンド（`./update/update.sh`）は、待機のサービスが残っていれば、この実行を案内します。
3. カードリーダーを接続していたマシンの共有を解除します。
   - Windows：管理者のPowerShellで `usbipd unbind --busid <BUSID>` を実行します（`usbipd list` で確認します）。「カードリーダーの共有」ツールが追加したファイアウォールのルール（`Mirune card reader (usbipd)`）は、`Remove-NetFirewallRule -DisplayName 'Mirune card reader (usbipd)'` で削除します。usbipd-winが不要なら、`winget uninstall usbipd` で削除します。
   - Linux：手元に「カードリーダーの共有」ツールがあれば、`sudo sh mirune-card-share.sh unshare` を実行します。ツールがなければ、`sudo usbip unbind -b <BUSID>` を実行し、`sudo systemctl disable --now mirune-card-share.service` のあとで、`/etc/systemd/system/mirune-card-share.service`、`/etc/modules-load.d/mirune-card-share.conf`、`/etc/mirune-card-share`、`/usr/local/lib/mirune-card-share` を削除します。ufwに3240番の許可を追加していたときは、`sudo ufw status numbered` で確認して削除します。
