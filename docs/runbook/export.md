# 録画のバックアップ（NASなどへのコピー）の手順

録画を、NASなどのバックアップ先へ自動でコピーするための、録画サーバーでの準備の手順です。バックアップ先の追加・変更は、設定の「保存先と自動削除」の「録画のバックアップ」で行います。設計は`docs/design/export.md`です。

録画サーバーがLinux（UbuntuかDebian）のときは「NASをマウントする」、Windows（WSL2）のときは「Windows（WSL2）でマウントする」の手順で準備します。Windows（WSL2）の手順のうち、**NASのSMBの共有（`cifs`）と、Windowsを再起動したあとの戻り方は、まだ実機で確認していません**（その節の冒頭）。

## 前提

| 項目 | 条件 |
| --- | --- |
| バックアップ先 | NFSかSMBで共有したNASのフォルダー、または録画サーバーに接続した外付けのディスクです |
| 置き場所 | 録画サーバーの`MIRUNE_EXPORT_ROOT`（`.env`。既定は`<MIRUNE_DATA_DIR>/export`、通常は`/var/lib/mirune/export`）です。インストーラーが作成して`.env`に記録します（以前のバージョンでインストールした環境では、`.env`に書かれていないことがあります。そのときは既定の場所です）。バックアップ先は、**この置き場所の直下のフォルダー**にマウントします。置き場所そのものにはマウントしません。Windows（WSL2）では、Mirune用のLinuxの環境（distro `mirune`）の中の場所です |
| 書き込みの権限 | workerを動かすユーザー（`.env`の`MIRUNE_UID`・`MIRUNE_GID`。既定は1000。Windows（WSL2）では`MIRUNE_GID`が1001のことがあります）が、マウントしたフォルダーに書き込めることが必要です |

## 注意事項

- **Miruneは、バックアップ先のファイルを削除しません。** 残すのをやめても、Miruneで自動削除されても、バックアップ先のファイルは残ります。空き容量の管理は、NASの側で行ってください。
- **バックアップ先のファイルは、Miruneでは再生できず、Miruneへ復元することもできません。** ほかのプレーヤーで再生します。
- 対象を「すべての録画」にすると、残していない番組は、コピーが済むのを待たずに自動削除されます。コピーが追いつかないと、コピーされない番組があります。必ず残したい番組は「残す」を選択してください。
- NASが外れている間は、フォルダーが空になり、目印（`.mirune-export`）が見えなくなるため、Miruneはコピーを停止します（録画サーバーのディスクへ書き続けることはありません）。目印は削除しないでください。

## NASをマウントする

Windows（WSL2）の録画サーバーでは、この節ではなく「Windows（WSL2）でマウントする」の手順で行います。

例では、置き場所を`/var/lib/mirune/export`、フォルダーの名前を`nas-nfs`・`nas-smb`とします。NASのアドレスは`192.0.2.10`、共有の名前は`<共有の名前>`に置き換えてください。

### 1. マウントするフォルダーを作成する

```bash
sudo mkdir -p /var/lib/mirune/export/nas-nfs /var/lib/mirune/export/nas-smb
```

### 2. NFSのとき

NFSのクライアントを入れます。

```bash
sudo apt install nfs-common
```

`/etc/fstab`に次の1行を追加します（1行で書きます）。

```text
192.0.2.10:/<共有の名前>  /var/lib/mirune/export/nas-nfs  nfs  soft,timeo=150,retrans=3,nofail,x-systemd.automount,x-systemd.mount-timeout=30,_netdev  0  0
```

- `soft`：NASが応答しないときに、読み書きを打ち切ります。`hard`（既定）にすると、NASが止まったときにコピーの処理が終了せず、更新コマンドでのworkerの停止が遅れることがあります。
- `nofail`：NASが起動していなくても、録画サーバーの起動を止めません。
- `x-systemd.automount`：フォルダーを最初に開いたときにマウントします。NASがあとから起動しても、自動でつながります。
- NAS側では、録画サーバーのアドレスに読み書きを許可し、書き込まれたファイルの所有者が`MIRUNE_UID`・`MIRUNE_GID`になるようにします（NASの機種によって、「すべてのユーザーを指定のユーザーとして扱う」（`all_squash`と`anonuid`・`anongid`）などの設定で行います）。

### 3. SMBのとき

SMBのクライアントを入れます。

```bash
sudo apt install cifs-utils
```

NASのユーザー名とパスワードを、rootのみが読めるファイルに書きます。

```bash
sudo install -m 600 -o root -g root /dev/null /etc/mirune-smb-credentials
sudo nano /etc/mirune-smb-credentials
```

```text
username=<NASのユーザー名>
password=<NASのパスワード>
```

`/etc/fstab`に次の1行を追加します（1行で書きます）。`uid`・`gid`には、`.env`の`MIRUNE_UID`・`MIRUNE_GID`の値を書きます。

```text
//192.0.2.10/<共有の名前>  /var/lib/mirune/export/nas-smb  cifs  credentials=/etc/mirune-smb-credentials,uid=1000,gid=1000,file_mode=0664,dir_mode=0775,vers=3.0,nofail,x-systemd.automount,x-systemd.mount-timeout=30,_netdev  0  0
```

- `uid`・`gid`：SMBにはLinuxの所有者がないため、マウントしたファイルをworkerのユーザーのものとして見せます。合っていないと、Miruneが書き込めません。
- `vers=3.0`：NASが対応していれば、3.0以降を指定します。古いNASで失敗するときは`vers=2.1`を試します。
- 名前の長さの上限が短いNASでは、長い番組名のファイルが作成できないことがあります。

NASのアドレスの代わりに、`<NASのホスト名>`を書くこともできます。

### 4. マウントを確かめる

```bash
sudo systemctl daemon-reload
ls /var/lib/mirune/export/nas-nfs
findmnt /var/lib/mirune/export/nas-nfs
```

`findmnt`にNASの共有が表示されれば、マウントされています。workerのユーザーで書き込めることも確かめます。

```bash
sudo -u '#1000' touch /var/lib/mirune/export/nas-nfs/.mirune-write-test && sudo -u '#1000' rm /var/lib/mirune/export/nas-nfs/.mirune-write-test
```

### 5. Miruneに伝える

置き場所の下にあとから追加したマウントが、Miruneのコンテナの中から見えるかは、`.env`の`MIRUNE_BIND_PROPAGATION`で決まります。

```bash
grep MIRUNE_BIND_PROPAGATION ~/mirune/deploy/.env
```

- `rslave`のとき：そのまま次へ進みます。
- 書かれていない、または`rprivate`のとき：更新コマンド（`./update/update.sh`）でworkerを作り直すまで、コンテナの中からNASが見えません。設定の「保存先と自動削除」の「録画のバックアップ」で「フォルダーを再確認する」を選択しても表示されないときは、更新コマンドを実行してください。

### 6. バックアップ先を追加する

設定の「保存先と自動削除」の「録画のバックアップ」で「設定する」を選択し、「バックアップ先を追加」からフォルダーを選択します。

- 「マウントされていない可能性があります」と表示されたときは、そのフォルダーにNASがマウントされていません（録画サーバーのディスクの上のフォルダーです）。4.でマウントを確かめてください。外付けのディスクを録画サーバーのディスクと同じファイルシステムに置いている場合など、意図したものであれば、そのまま追加できます。
- 「別のMiruneが使用していました」と表示されたときは、以前に別のMirune（入れ直す前のMiruneを含む）がバックアップ先にしていたフォルダーです。追加すると、目印をこのMiruneのものに書き直します。前のファイルは上書きしません。

## Windows（WSL2）でマウントする

> **一部は実機で確認していません。** Windowsに接続したディスク（4.の`drvfs`）の手順は、Windows 11の実機（WSL 3.0.5）で確認しました。NASのSMBの共有（3.の`cifs`）、Windowsを再起動したあとの戻り方、NASが止まっていたとき・止まって戻ったときは、まだ確認していません（`docs/design/export.md` §13の6）。SMBの共有を試す場合は、まず小さい番組の1本で、コピーが済むこと（処理の状況）と、Windowsを再起動したあとにバックアップ先が「利用できます」に戻ることを確認してください。

Windows（WSL2）では、Miruneは、Windowsの中のMirune用のLinuxの環境（distro `mirune`）で動作しています。バックアップ先は、その環境の中の置き場所（既定は`/var/lib/mirune/export`）の下にマウントします。Linuxの録画サーバーとの違いは次の3つです。

- **マウントは、Linuxの環境の`/etc/fstab`に記述します。** `wsl -d mirune`で開いた画面で`sudo mount`を実行しても、Miruneのコンテナを動作させる仕組み（Docker）からは見えません（画面とDockerで、マウントの見え方が別のためです）。`/etc/fstab`のマウントは、Linuxの環境が起動するたびに、両方から見える形でマウントされます。
- **マウントしたあとは、workerを再起動します。** Windows（WSL2）では、`.env`に`MIRUNE_BIND_PROPAGATION`は書かれません（Dockerを動作させる側で、マウントの伝わり方がprivateのためです）。そのため、Miruneのコンテナが起動したあとに置き場所の下へ追加したマウントは、workerを再起動するまでコンテナの中から見えません。Linuxの環境を起動したときにマウントできていれば、再起動は不要です。
- **`x-systemd.automount`は付けません。** WSLは、Linuxの環境が起動するときに`/etc/fstab`のマウントを自分で処理するため、`x-systemd.automount`は効きません（付けても害はありません）。Linuxの環境が起動したときにNASやディスクがなかった場合に、付けた行がどう動くかは確認していません。

例では、置き場所を`/var/lib/mirune/export`、フォルダーの名前を`nas-smb`（NASのSMBの共有）・`usb-e`（Windowsに接続した外付けのディスク。ドライブ`E:`）とします。NASのアドレスは`192.0.2.10`、共有の名前は`<共有の名前>`に置き換えてください。

### 1. Linuxの環境を開く

PowerShellで次を実行し、Mirune用のLinuxの環境に入ります。以降のコマンドは、その中で実行します。

```powershell
wsl -d mirune
```

インストーラーは、この環境のsystemdを有効にしています。次のコマンドで`systemd`と表示されることを確認します。

```bash
ps -p 1 -o comm=
```

workerを動作させるユーザーの番号も確認します（`MIRUNE_UID`・`MIRUNE_GID`）。

```bash
grep -E '^MIRUNE_(UID|GID|EXPORT_ROOT)=' ~/mirune/deploy/.env
```

以降の`/etc/fstab`の行の`uid=`・`gid=`には、表示された値をそのまま記述します（`.env`に書かれていないときは、この画面で`id`を実行して表示される`uid=`・`gid=`の値です）。Windowsのインストーラーで作成した環境では、`MIRUNE_GID`は1000ではなく1001になります（1000は、別のグループが使用しているためです）。

### 2. マウントするフォルダーを作成する

```bash
sudo mkdir -p /var/lib/mirune/export/nas-smb /var/lib/mirune/export/usb-e
```

### 3. NASのSMBの共有のとき（おすすめ）

SMBのクライアントを導入します。

```bash
sudo apt install cifs-utils
```

NASのユーザー名とパスワードを、rootのみが読めるファイルに記述します。

```bash
sudo install -m 600 -o root -g root /dev/null /etc/mirune-smb-credentials
sudo nano /etc/mirune-smb-credentials
```

```text
username=<NASのユーザー名>
password=<NASのパスワード>
```

`/etc/fstab`に次の1行を追加します（1行で記述します）。`<MIRUNE_UID>`・`<MIRUNE_GID>`は、1.で確認した値に置き換えます。

```text
//192.0.2.10/<共有の名前>  /var/lib/mirune/export/nas-smb  cifs  credentials=/etc/mirune-smb-credentials,uid=<MIRUNE_UID>,gid=<MIRUNE_GID>,file_mode=0664,dir_mode=0775,vers=3.0,nofail,_netdev,x-systemd.mount-timeout=30  0  0
```

- `uid`・`gid`：SMBにはLinuxの所有者がないため、マウントしたファイルをworkerのユーザーのものとして見せます。合っていないと、Miruneが書き込めません。
- `nofail`：NASが起動していなくても、Linuxの環境の起動を止めません（Miruneの全録はそのまま起動します）。
- `_netdev`：ネットワークの共有であることを示します。
- `x-systemd.automount`は付けません（この節の冒頭）。
- NASは、名前ではなくアドレス（IPv4）で指定します。Linuxの環境の中では、名前がIPv6のアドレスにしか解決できないことがあります。`<NASのホスト名>`で指定するときは、Linuxの環境の中でIPv4のアドレスに解決できることを確かめてください（`getent ahostsv4 <NASのホスト名>`）。
- NASの代わりに、このWindowsのPCの共有フォルダーを使うときも、PCの名前ではなくアドレスで指定します。Linuxの環境の名前はWindowsのPCと同じ名前になるため、PCの名前を引くと、Linuxの環境そのものか、IPv6のアドレスのみが返ることがあります。WSLの既定（NAT）では、Linuxの環境から見たWindowsのアドレスは既定のゲートウェイ（`ip route`の`default via`の値）ですが、Windowsを再起動すると変わることがあります。WindowsのLANのアドレスを指定することをおすすめします。
- NASのパスワードはLinuxの環境の中のファイルに置きます。Windowsの資格情報は使用しません。

### 4. Windowsに接続した外付けのディスクのとき

Windowsでドライブ文字（例`E:`）が付いている外付けのディスクを、Windowsの仕組み（`drvfs`）でマウントします。ディスクは、WindowsでNTFSにフォーマットしておくことをおすすめします。

`/etc/fstab`に次の1行を追加します（1行で記述します）。`<MIRUNE_UID>`・`<MIRUNE_GID>`は、1.で確認した値に置き換えます。

```text
E:  /var/lib/mirune/export/usb-e  drvfs  metadata,uid=<MIRUNE_UID>,gid=<MIRUNE_GID>,umask=022,nofail  0  0
```

ドライブの中のフォルダーを指すときは、区切りの`\`を`\134`と記述します（`/etc/fstab`では`\`が特別な意味を持つためです。`\134`は`\`の8進数の表し方です）。フォルダーは、先にWindowsで作成しておきます。例えば`E:\Mirune\backup`は次のように記述します。

```text
E:\134Mirune\134backup  /var/lib/mirune/export/usb-e  drvfs  metadata,uid=<MIRUNE_UID>,gid=<MIRUNE_GID>,umask=022,nofail  0  0
```

- `metadata`：Linuxの所有者と権限を、NTFSに記録します。
- `uid`・`gid`：マウントしたファイルを、workerのユーザーのものとして見せます。合っていないと、Miruneが書き込めません。
- `nofail`：ディスクが接続されていなくても、Linuxの環境の起動を止めません。
- Windowsのドライブは、Linuxの環境からは読み書きが遅くなります。録画のバックアップは、大きいファイルを速さの上限（既定は20 MB/秒）で順に書くので、使用できます（実機で3本を書き出し、元と同じ内容になることを確かめました）。
- NTFSで使用できない文字（`?`、`:`など）を含む番組名は、その文字を全角に置き換えたファイル名で書き込みます。
- コピーのあとの読み直しは、Windowsのファイルの仕組みを経由して読みます。ディスクに書かれたことまでは確かめられない場合があります（Windowsが手元に持っている内容を読むことがあるため）。
- NASの共有を`drvfs`で（`\\192.0.2.10\<共有の名前>`の形で）マウントすることは、おすすめしません。Miruneの起動のタスクはパスワードを保存しない形で動作するため、Windowsの資格情報でNASに接続できない可能性があります。NASは3.の`cifs`でマウントします。

### 5. マウントして確かめる

次のどちらかで、記述したマウントを有効にします。

- **録画を止めずに行う**：Linuxの環境の中で、Dockerを動作させる側（systemd）にマウントさせ、workerを再起動します。workerの再起動の間、変換と再生が一時的に止まります（全録は止まりません。変換中だった番組は、最初からやり直します）。

  ```bash
  sudo systemctl daemon-reload
  sudo systemctl start "$(systemd-escape -p --suffix=mount /var/lib/mirune/export/nas-smb)"
  cd ~/mirune/deploy && docker compose restart worker
  ```

  外付けのディスクのときは、パスを`/var/lib/mirune/export/usb-e`にします。

- **Linuxの環境を起動し直す**：PowerShellで`wsl --terminate mirune`を実行します（起動のタスクが30秒後に起動し直します）。全録も約1分止まります。

Dockerを動作させる側からマウントが見えることを確かめます。`findmnt`にNASの共有（またはドライブ）が表示されれば、マウントされています。

```bash
sudo nsenter -t 1 -m -- findmnt /var/lib/mirune/export/nas-smb
```

Miruneのコンテナの中から書き込めることも確かめます。

```bash
cd ~/mirune/deploy
docker compose exec -T worker sh -c 'touch /srv/mirune/export/nas-smb/.mirune-write-test && rm /srv/mirune/export/nas-smb/.mirune-write-test && echo ok'
```

`ok`と表示されれば、書き込めます。「Permission denied」と表示されるときは、`/etc/fstab`の`uid`・`gid`を確かめます。

### 6. バックアップ先を追加する

Linuxの録画サーバーと同じです（「NASをマウントする」の6）。

### Windowsを再起動したとき・NASが止まっていたとき

- Linuxの環境が止まって起動し直したときは、`/etc/fstab`の記述から、自動でマウントし直します。Miruneのコンテナは、マウントのあとに起動するので、そのままバックアップ先が見えます。コピーの途中で止まったときも、起動し直したあとにコピーが最後まで済みます（Windowsに接続したディスクで、`wsl --terminate mirune`で確かめました）。
- Windowsを再起動したときも、同じく自動でマウントし直す見込みです（確認していません）。
- Linuxの環境が起動したときにNASが止まっていた（またはディスクが接続されていなかった）ときは、マウントされない見込みです（確認していません）。バックアップ先は「見つかりません」のままになり、NASを起動しても自動では戻りません。NASを起動してから、5.の「録画を止めずに行う」のコマンドを実行してください。
- マウントしたあとでNASが一時的に止まったときは、SMBの接続が自動でつながり直す見込みです（確認していません）。戻らないときは、5.のコマンドを実行してください。

## 再び認識されないとき

Windows（WSL2）の録画サーバーでは、「Windows（WSL2）でマウントする」の「Windowsを再起動したとき・NASが止まっていたとき」を先に確認してください。

設定の画面やお知らせで「バックアップ先が見つかりません」と表示され、NASの電源と接続を確認しても戻らないときは、次の順に確かめます。

1. 録画サーバーで、マウントされているかを確かめます。

   ```bash
   findmnt /var/lib/mirune/export/nas-nfs
   ls -a /var/lib/mirune/export/nas-nfs
   ```

   何も表示されないときは、マウントし直します（`sudo mount /var/lib/mirune/export/nas-nfs`）。`x-systemd.automount`のときは、`ls`でフォルダーを開くとマウントされます。

2. `ls -a`で目印（`.mirune-export`）が表示されるかを確かめます。表示されないときは、別の共有をマウントしている可能性があります。`/etc/fstab`の共有の名前を確かめてください。目印を誤って削除したときは、設定の画面でバックアップ先を削除し、同じフォルダーを追加し直します（バックアップ済みのファイルは残り、同じ名前・同じ中身のファイルはコピーし直しません）。

3. 録画サーバーでは見えるのに、Miruneで「見つかりません」のままのときは、置き場所の下のマウントがコンテナの中へ伝わっていません（`.env`の`MIRUNE_BIND_PROPAGATION`が`rslave`でない）。更新コマンド（`./update/update.sh`）でworkerを作り直すと、見えるようになります。作り直しの間、変換と再生が一時的に止まります（全録は止まりません）。

4. 戻ったあとは、待ちの番組のコピーを自動で再開します。処理の状況の「録画のバックアップ」で確かめられます。

## 状態を確かめる

画面のほかに、録画サーバーで次のコマンドで確かめられます。

```bash
docker compose run --rm --no-deps -T admin admin export status
```
