# 対応チューナー

Miruneは、チューナーをmirakcの受信コマンドから利用します。録画サーバーに接続したチューナーのほか、同じLAN上のMirakurun／mirakcのチューナーも利用できます。ネットワーク上のチューナーを持つマシンの準備は、[手順書](runbook/tuner-pc-mirakurun.md)をご覧ください。

## 動作を確認したもの

| チューナー                                                | 接続方法                            | 確認した放送と機能                                                                 |
| --------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------- |
| PT3                                                       | 録画サーバーに接続（DVBドライバー） | 地デジの全録・予約録画・ライブ視聴。BS・CSは、受信できる環境がなく確認していません |

## 同じ仕組みで動作する見込みのもの（動作は確認していません）

- インストーラーと初期設定が自動で検出するもの：チューナーの検出と受信には、[ISDBScanner](https://github.com/tsukumijima/ISDBScanner)と[recisdb](https://github.com/kazuki0824/recisdb-rs)を使用します（PT1・PT2・PT3のchardev版のドライバーでは、アンテナへの給電を維持するため、受信にrecpt1を使用します）。ISDBScannerが対応するPT1・PT2・PT3、PLEX PX-W3U4・PX-Q3U4・PX-W3PE4・PX-Q3PE4・PX-W3PE5・PX-Q3PE5・PX-MLT5PE・PX-MLT8PE・PX-M1UR・PX-S1UR、e-BetterのDTV02A・DTV03A、DVBドライバーの機種が対象です。機種ごとの受信できる放送とデバイスは、初期設定で自動的に決定されます（動作を確認したのは、上の表のものです）
- 自動で検出されないチューナー（対応していないドライバー、ケーブルテレビのパススルーなど）：受信コマンドを手動で入力して利用できる見込みです（許可が必要です。[手順書](runbook/install.md)の6.7）
- 同じLAN上で動作するMirakurunと、ネットワーク上のmirakc。接続先がmirakcの場合は、マシンごとの「ほかの録画に譲る」の設定は機能しません

## Windows（WSL2）

Windows（WSL2）では、PCに直接接続したチューナー（PT3などのPCIe、PLEXなどのUSB）は利用できません。同じLAN上のMirakurun／mirakcのチューナーを利用します（[Windowsの手順書](runbook/install-windows.md)）。
