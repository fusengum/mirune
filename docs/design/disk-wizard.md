# 画面からのディスクの追加（ディスクの追加のウィザード）の設計

設定の画面からディスクを追加するウィザードの設計。root の権限が要る作業は`guard`が実行する（§0）。実機で確かめる点は§12。

## 0. 決定事項

| # | 決定 |
| --- | --- |
| K1 | 設定の画面から、このマシンにつないだディスクを、全録の録画先か変換済みの保存先として追加できるようにする。パスを入力する形は「詳細設定」に置く（自分でマウントしたい人のため） |
| K2 | **root の権限が要る作業は、既存の`guard`に追加する**（root の別のサービスは足さず、画面に実行するコマンドを表示する方式も取らない）。操作は「ディスクの一覧」「空のディスクのフォーマット」「マウント」の3つのみ。作業は使い捨ての特権コンテナで行い、中身は新規インストールの処理（`installer.md` §16）を使い回す。待ち受けのポートは追加しない |
| K3 | 事故を防ぐ決まり：ディスクはWWNかシリアル番号で特定する。フォーマットは空のディスクのみで、実行の直前に`wipefs -n`で確認し直す。確認の画面で機種名を入力してもらう。パーティションを削除する操作は作らない。マウント先は`<根>/diskN`のみ |
| K4 | 範囲はこのマシンのディスクのみ。NASは、利用者がマウントする書き出し先（`export.md` §2.2、`MIRUNE_EXPORT_ROOT`）のまま。Windows（WSL2）はディスクの作業がWindows側でしかできないため、Windowsのインストーラーに追加する（§9） |

## 1. 要約

- 設定の「保存先と自動削除」に、ボタン「ディスクを追加」を配置する。ウィザードは「用途」→「ディスク」→「確認」→「実行」→「完了」の5画面。「＋ 保存先を追加」（パスの入力）は、同じ画面の「詳細設定」の中に置く。
- webは作業を`setup_tasks`に積む（種類`disk-list`・`disk-format`・`disk-mount`）。`guard`が数秒ごとに`psql`で拾い、使い捨ての特権コンテナでホストの名前空間に入って実行し、結果を同じ行に書く。webと`guard`のあいだに通信路も待ち受けも追加しない。
- `guard`は入力を信用しない。ディスクの判別、空であることの確認、マウント先の決定は、実行のたびに`guard`の側で行い直す。webから受け取るのは「どのディスクか（WWNかシリアル番号）」「用途」「入力された機種名」のみ。
- マウント先は、用途の置き場所の根（ホストの`MIRUNE_RING_ROOT`か`MIRUNE_ARCHIVE_ROOT`）の直下の`diskN`。置き場所のバインドが`rslave`（`installer.md` §17.6-3）のため、コンテナを再作成せずに中から見え、全録は停止しない。`rslave`でない環境では、ウィザードはディスクの作業を行わず、理由と手順書の案内を表示する。
- マウントのあと、webは`probe-storage`と保存先の登録で、コンテナの中のパス（`/srv/mirune/ring/diskN`など）を登録する。目印（`.mirune-storage`）は、coordinatorが約1分で配置する。

## 2. 範囲

作るもの：

1. このマシンのディスクの一覧（用途に使用できるか、使用できないなら理由）
2. 空のディスクのフォーマット（GPTのパーティション1つ、ext4）とマウント
3. フォーマット済み（ext4・xfs・btrfs）で、マウントも`/etc/fstab`への記述もないディスクのマウント（中身は削除しない）
4. マウントしたディスクの、保存先への登録

作らないもの：

- パーティションの削除・作成し直し、中身のあるディスクのフォーマット（手順書で`wipefs -a`を案内する。`installer.md` §16.3と同じ）
- RAID・LVM・暗号化の構成、NAS（NFS・SMB）のマウント
- ディスクの取り外し（`/etc/fstab`の行の削除）。保存先の「使用しない」はそのまま使える。行の削除はアンインストーラー（`installer.md` §16.4）か手作業
- 既存の保存先の移動、録画データの移動
- Windows（WSL2）の録画サーバーでのディスクの作業（§9。画面は案内のみ）

## 3. 構成

```
ブラウザ ──(HTTPS)── web ──(INSERT)── Postgres（setup_tasks）
                                         ▲
                       guard ──(docker exec postgres psql：取得・更新)
                         │
                         └─(docker run --rm --privileged --pid=host --network=none)
                              使い捨てのコンテナ ── nsenter -t 1 -m ── ホストの lsblk・wipefs・sfdisk・mkfs.ext4・mount・/etc/fstab
```

### 3.1 作業の受け渡し（`setup_tasks`）

- 表`setup_tasks`に種類を3つ追加する（`setupTaskKinds`）。行の作り方、進み具合（`progress`）、結果（`result`）、失敗（`error`・`failed`の理由）、画面の`useSetupTask`は、ほかの作業と同じものを使用する。種類の制約（`check`）の値の追加はマイグレーションで行う（追加のみ。古いプログラムはこの種類の行を作らない）。
- `disk-*`の行は、setupキューに積まない（coordinatorは処理しない）。coordinatorの`setup.ts`は、`disk-*`の行を無視することを明記する（誤って積まれても`skipped`）。
- **取得**：`guard`は3秒ごとに、次の1文で1件のみを取得して`running`にする（同時に1件。2つ目は待つ）。

  ```sql
  UPDATE setup_tasks SET status = 'running', updated_at = now()
   WHERE id = (SELECT id FROM setup_tasks
                WHERE status = 'queued' AND kind IN ('disk-list','disk-format','disk-mount')
                ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING id, kind, params::text;
  ```

- **書き込み**：結果のJSONは`psql -v`の変数で渡し（`:'result'::jsonb`）、文字列の連結でSQLを作らない。
- **古い行**：`guard`は毎回、`running`のまま20分（時間の上限の15分より長い）更新のない`disk-*`の行を`failed`（理由`disk_interrupted`）にする。実行の間は30秒ごとに`updated_at`を進める。前の`guard`が作業の途中で停止した場合。フォーマットの途中で停止したディスクは、次の一覧で「使用できない（パーティションの表だけがある）」になる（§5.3）。
- **取得の間隔**：3秒。`docker exec`を3秒ごとに起動するのは、一覧の待ち時間（画面で「ディスクの検出中」を表示する時間）を数秒に収めるため。負荷が問題になれば、ウィザードを開いている間だけ短くする（webがRedisに印を置き、`guard`は印があるときのみ3秒、ないときは30秒）。最初は3秒のみで作り、計測して判断する。
- 既存の見張り（`watch.sh`の60秒のループ）とは別のループにする。見張りのループがホストの古い部品（systemdのタイマー）で休止している間も、ディスクの作業は受け付ける。

### 3.2 使い捨ての特権コンテナ

- イメージは`guard`と同じもの（`mirune-guard`。composeが`MIRUNE_GUARD_IMAGE`で渡す）。`util-linux-misc`（`nsenter`）を追加する。`guard`の本体`guard.sh`が、ディスクの作業（`disk-task.sh`、3秒ごと）と見張り（`watch.sh`、60秒ごと）の2つのループを動かす。
- 起動：`docker run --rm --privileged --pid=host --network=none --label mirune.disk-task=<id> -e DISK_…=… mirune-guard:<版> sh /opt/mirune/disk-run.sh <操作> <引数…>`。引数は形を確かめた値のみで、配列のまま渡す（シェルで組み立て直さない）。置き場所の根・所有者・伝播・登録済みのパスは、`deploy/.env`と`storages`から読んで環境変数`DISK_*`で渡す。ネットワークは渡さない。`guard`自身は特権にしない（`guard`が持つのは`docker.sock`と読み取りの`/host`）。
- 中（`disk-run.sh`）では`nsenter -t 1 -m -u -i --`でホストのマウントの名前空間に入り、`deploy/lib/disks.sh`と`disk-op.sh`をつなげて標準入力でホストの`sh`に渡す。**ホストの**`lsblk`・`wipefs`・`sfdisk`・`partprobe`・`udevadm`・`mkfs.ext4`・`blkid`・`findmnt`・`mount`・`systemctl`を実行する（新規インストールと同じ道具を、同じホストで使用する）。スクリプトを標準入力で渡すのは、ホストの名前空間からはコンテナのファイルが見えないため。
- 時間の上限：一覧は60秒、フォーマットとマウントは15分（大きなディスクの`mkfs.ext4`は遅延初期化で数十秒の見込み）。上限を過ぎたら`docker kill`して`failed`（`timeout`）にする。
- 出力：途中の段階は`@step formatting`・`@step mounting`の行（`guard`が`progress`の`phase`に書く）、最後の1行が結果のJSON（失敗は`{"failed":"disk_…","message":"…"}`）。標準エラーは`guard`のログに転記する。JSONはシェルの`printf`で作り、値はすべてエスケープの関数を通す。

### 3.3 置き場所の根と、伝播の前提

- `guard`は`/deploy/.env`から`MIRUNE_RING_ROOT`・`MIRUNE_ARCHIVE_ROOT`・`MIRUNE_UID`・`MIRUNE_GID`・`MIRUNE_BIND_PROPAGATION`を読む（既存の`watch.sh`の読み方を共用する）。
- `MIRUNE_BIND_PROPAGATION=rslave`でなければ、`disk-list`は一覧を返しつつ`canMount: false`（理由`propagation`）を返し、`disk-format`・`disk-mount`は`failed`（`disk_propagation`）にする。画面は「この録画サーバーでは、追加したディスクを再起動なしで認識できません。」と、手順書7.3（`--regenerate-compose`と`update.sh --include-recording`。全録が約85秒中断する）への案内を表示する。ウィザードからは全録を中断する操作をしない。
- 用途の根がルートのディスクの上か、別のディスクかは問わない（根の直下に新しいディスクを重ねるのみ）。根のディレクトリがない（外れている）ときは`failed`（`disk_root_missing`）。

## 4. 新規インストールの処理の使い回し

- ディスクの処理（`disk_table`・`disk_candidates`・`disk_describe`・`disk_reason`・マウント先の決定・`fstab_options`・`add_fstab_and_mount`・フォーマット）は`deploy/lib/disks.sh`に置き、installerと`guard`の両方から読み込む（試験は`install-disks.test.ts`）。
- `guard`のイメージのビルドのコンテキストは`deploy`とし、`deploy/lib/disks.sh`をコピーする（`.dockerignore`で`deploy/.env`などを除外する。秘密をイメージに入れない）。
- 両者に共通の点：
  1. `lsblk`の列に`WWN`・`SERIAL`・`TRAN`・`HOTPLUG`を含める。
  2. マウント先を決める関数に、置き場の親（`INSTALL_DISK_BASE`、installerは`/srv/mirune`）を引数で渡す。`guard`は用途の根を渡す。
  3. 実行の権限：installerは`run_priv`（sudo）、特権コンテナの中はrootのため、`run_priv`は何もせずに実行する（`id -u`が0なら直接）。
- installerだけのもの（質問、`MOUNT_DISKS`・`FORMAT_DISKS`の鍵、`prepared-mounts`）は共通にしない。

## 5. 操作

### 5.1 ディスクの特定（WWN・シリアル番号）

- ディスクの鍵は、`WWN`があれば`wwn:<WWN>`、なければ`serial:<SERIAL>`。`lsblk`の値を小文字にし、前後の空白を削除する。
- **どちらもないディスク**、または**同じ鍵のディスクが2台以上ある**（USBの変換器や仮想ディスクで同じシリアル番号になる例）ときは、一覧には表示するが操作できない（理由`no-id`・`duplicate-id`）。デバイス名（`sdb`）では特定しない。デバイス名は起動やディスクの抜き差しで入れ替わるため。
- 仮想マシンの仮想ディスクは、シリアル番号を設定しておけば使用できる（Proxmoxの`serial=`。手順書に記載する）。
- フォーマット・マウントの作業は、実行の直前に一覧を取り直し、鍵が一致するディスクが**ちょうど1台**のときのみ、その時点のデバイス名で実行する。

### 5.2 一覧（`disk-list`）

- 入力：なし。出力：ディスクごとに、鍵、機種名（`MODEL`）、シリアル番号の末尾4文字、容量（バイト）、種類（HDD・SSD・不明（仮想ディスク））、接続（`TRAN`：sata・nvme・usbなど）、分類、使用できないときの理由。さらに`canMount`と、用途ごとの根の空き。
- 分類は`installer.md` §16.1と同じ：OSのディスク・LVMなどの部品・読み取り専用・取り外せるもの・32 GiB未満・`loop`などは**返さない**。返すのは「マウントできる（`mount`）」「空（`blank`）」「使用できない（`show`）と理由」。
- このほかの理由：`no-id`、`duplicate-id`、`usb`（USBで接続したディスクは使用できないものとして表示する。§11のQ1）。
- 一覧は読み取りのみ。`wipefs`は使用しない（`lsblk`のみ）。

### 5.3 フォーマット（`disk-format`）

入力：`{ diskKey, purpose: 'ring' | 'archive', confirmModel }`。

1. `confirmModel`が、その時点の`MODEL`と一致する（前後の空白を除き、大文字と小文字は区別しない）ことを確認する。`MODEL`が空のディスクは、シリアル番号の全体を入力してもらう（webが画面を切り替える。`guard`も同じ規則で確かめる）。異なれば何もせずに`failed`（`disk_confirm_mismatch`）。
2. 鍵から現在のデバイスを1台に決める（§5.1）。
3. 分類が`blank`であること、マウントされていないこと、`wipefs -n -i -O TYPE /dev/<名前>`の出力が空であることを確認する。どれかが異なれば何もせずに`failed`（`disk_not_blank`）。
4. `installer.md` §16.3のフォーマット：`sfdisk`でGPTのパーティションを1つ、`partprobe`・`udevadm settle`、`mkfs.ext4 -q -L mirune-diskN -m 0`。途中で失敗したら`wipefs -a`でパーティションの表を削除し、空に戻して`failed`（直前に空と確認してあるため削除してよい。§16.3と同じ）。
5. 続けて§5.4のマウントを行う（フォーマットとマウントは1つの作業。フォーマットしただけのディスクを残さない）。

### 5.4 マウント（`disk-mount`、およびフォーマットの続き）

入力：`{ diskKey, purpose, fsUuid }`（`fsUuid`は一覧の行のファイルシステムのUUID。パーティションの名前もディスクの名前と同じく入れ替わるため、UUIDで指定する）。

1. 鍵からデバイスを1台に決め、そのディスクの中の`fsUuid`の行の分類が`mount`であることを確認する（フォーマットの続きでは、作成したパーティション）。
2. **マウント先を`guard`が決める**：用途の根の直下の`disk1`、`disk2`…のうち、`/etc/fstab`になく、ないか空のディレクトリで、保存先として登録されていないもの（webが`params`に入れた値は使用しない）。
3. `add_fstab_and_mount`（`installer.md` §16.3）：二重に追加しない、追加する行のみを`findmnt --verify --tab-file`で確認する、`/etc/fstab.mirune.bak`に控えてから書き込む、`systemctl daemon-reload`、`mount`、失敗したら控えから復元する。印の注釈は`# Miruneの画面から追加しました（docs/design/disk-wizard.md）`にする（アンインストーラーの`fstab`の項目が同じ形で見つけられるよう、注釈の判定はinstallerと画面の2つの文を受け付ける）。
4. マウント先の所有者を`MIRUNE_UID:MIRUNE_GID`にする（フォーマットしたディスクのみ。既存のファイルシステムは、根のディレクトリの所有者のみを変更し、中のファイルには触れない）。
5. 結果：`{ hostPath, containerPath, totalBytes }`。`containerPath`は`/srv/mirune/ring/diskN`か`/srv/mirune/archive/diskN`。

### 5.5 保存先への登録

- webは結果を受け取ったら、`probe-storage`（worker）で`containerPath`を確認する。確認の項目に「親のディレクトリと別のファイルシステムであること」（`stat`の`dev`の比較）を追加する。同じなら、コンテナの中からまだ見えていない（伝播していない）ため、登録しない。5秒おきに3回まで確認し直し、見えなければ「ディスクはマウントしましたが、Miruneから認識できません。」と手順書7.3の手順4を案内する。workerは、`mountExpected`の確認ではディレクトリを作らず、見えなければ`disk_not_visible`で失敗にする（`assertSeparateMount`）。やり直しは画面が行う。
- 確認が済めば、保存先を登録する（名前は空。表示名は種類と場所から決まる）。全録の録画先なら、完了の画面に「局ごとの録画先は、全録の設定で選択してください。」と全録の設定へのリンクを表示する。

## 6. 権限と安全

- API（`POST /api/settings/disks/list`・`format`・`mount`、`GET`は作業の状態）は**管理者のみ**（標準ユーザーは403。`users.md`）。別のサイトからの要求は拒否する（`plain-server.md`）。
- 同時に実行できるディスクの作業は1件（APIは、`disk-format`・`disk-mount`の`queued`・`running`があれば409）。
- `guard`は`params`を`zod`ではなく、シェルで次のみ受け付ける：`diskKey`は`^(wwn|serial):[0-9a-z._:-]{1,128}$`、`purpose`は`ring`か`archive`、`confirmModel`は1〜128文字で、制御文字を含まない。外れたら`failed`（`disk_invalid`）。
- 特権コンテナに渡すのは、検証済みの値のみ（引数の配列と環境変数。§3.2）。シェルの`eval`は使用しない。`disk-op.sh`も、鍵・用途・UUIDの形を確かめ直す。
- 記録：`setup_tasks`の行（依頼したユーザー、鍵、入力された機種名、結果）を残す。`guard`のログにも、操作・鍵・デバイス名・マウント先を1行で記録する。
- 守る範囲の確認：webが乗っ取られた場合にできることは、「空のディスクのフォーマット」と「未使用のファイルシステムのマウント（中身は削除しない）」に限られる。データのあるディスク、マウント済みのディスク、OSのディスクには、`guard`の確認で到達しない。

## 7. 画面

設定の「保存先と自動削除」（`/settings/storage`）。文言は`ui-wording.md`に合わせる（ですます調、漢語の動詞、状態は名詞の形）。カードやセルの左にアクセントの線を付けない（状態は背景の色とラベルで区別する）。

### 7.1 配置

- 保存先の一覧の下に、ボタン「ディスクを追加」。
- その下に、閉じた状態の「詳細設定」。開くと、パスの入力（`AddStorageForm`）と、説明「自分でマウントした場所を、パスを入力して登録します。」を表示する。初期設定ウィザードの保存先の手順には出さない（§11のQ3）。
- Windows（WSL2）の録画サーバーでは、ウィザードの代わりに「ディスクの追加は、Windowsのインストーラーで行います。」と手順書の案内を表示する（§9）。WSL2かは、webがカーネルの版（`/proc/version`に`microsoft`を含むか。コンテナはホストのカーネルを共用する）で判断する。guardの一覧も`platform: 'wsl'`を返すので、判断を誤っても作業は行わない。
- 実装：ボタン「ディスクを追加」で開く欄に、ウィザード（`DiskWizard.tsx`）と詳細設定（`<details>`）を並べる。フォーマット・マウントの作業が待ちか実行中なら、画面を開いたときに欄を開き、実行の画面から始める（`loadActiveDiskTask`）。
- API（`/api/settings/disks/*`。管理者のみ）：`list`・`format`・`mount`は`setup_tasks`に行を作るのみ（guardが取得する。キューには積まない）。`format`・`mount`は、ほかのフォーマット・マウントが待ちか実行中なら409。`register`は終わった作業の結果のパスと入力の用途で、`probe-storage`（`mountExpected: true`）を頼む。確認が済んだら、画面は`POST /api/settings/machines/storages`で登録する。

### 7.2 ウィザード

| 画面 | 見出し | 内容 |
| --- | --- | --- |
| 1 | 用途 | 「全録の録画先」「変換済みの保存先」から選択する（DRのまま保存するMiruneでは、後者を「DR（放送画質）の保存先」と表示する。`storeMode`の表示名に合わせる） |
| 2 | ディスク | 「ディスクの検出中」のあと、ディスクの一覧。行ごとに機種名、容量、種類、接続、シリアル番号の末尾4文字、状態のラベル：「そのまま使用できます（中身は削除しません）」「空のディスクです（フォーマットが必要です）」「使用できません」と理由。使用できないものは選択できない。「もう一度検出する」。一覧が空なら「追加できるディスクが見つかりません。ディスクの接続を確認してください。」 |
| 3 | 確認 | マウントのみ：「このディスクを〈用途〉として使用します。中身は削除しません。」。フォーマット：「このディスクをフォーマットします。ディスクの中身はすべて削除されます。」と、機種名・容量・シリアル番号（全体）、入力欄「確認のため、機種名を入力してください」。一致するまで実行のボタンは押せない（`guard`も確かめる） |
| 4 | 実行 | 「フォーマット中」「マウント中」「登録中」。作業の途中で画面を閉じても、作業は続く（再び開くと状態を表示する） |
| 5 | 完了 | 「〈表示名〉を追加しました。」と容量。全録の録画先なら全録の設定へのリンク |

- 失敗の文は「何が起きたか」＋「できること」の2文まで（例：「ディスクの状態が確認のときと異なるため、フォーマットを中止しました。もう一度検出してください。」）。理由ごとの文は`disk-messages.ts`にまとめる。

## 8. 試験

- `deploy/lib/disks.sh`：`install-disks.test.ts`。鍵（WWN・シリアル番号、ない、重複）、USB、マウント先の決定（根を渡す、登録済みを避ける）を追加する。
- `guard`の作業（`deploy/storage/disk-task.test.ts`）：`docker`・`psql`・ホストの道具を作り物にする。取得が1件ずつ、古い`running`の片づけ、入力の検証（不正な鍵・用途・制御文字）、機種名の不一致で何もしない、直前の`wipefs -n`で署名が見つかれば何もしない、鍵が2台に該当すれば何もしない、`rslave`でなければ何もしない、マウント先を`params`から取らない、時間切れ、結果のJSONのエスケープ。
- web：APIの権限（標準ユーザーは403）、同時実行の409、画面（ラベル、入力が一致するまで押せない、Windowsの案内、詳細設定の中のパスの入力）、`ui-wording.test.ts`。
- worker：`probe-storage`の「別のファイルシステム」の確認。
- マイグレーション：種類の制約の追加の結合試験（`runMigrationsThrough`）。

## 9. Windows（WSL2）

- 録画用のディスクは、Windows側のインストーラーが準備する（`installer.md` §13.6：今あるドライブに作るVHDXか、ディスクを丸ごと`wsl --mount --bare`）。WSL2の中からは、Windowsのディスクの一覧も、物理ディスクの受け渡しもできない。そのため、画面からは行わない。
- Windowsのインストーラーに「録画用のディスクを追加する」（`Invoke-MiruneAddDisk`、`-AddDisk`）を追加する。流れは§13.6の2つの作成方法をそのまま使用し、用途（全録の録画先か変換済みの保存先）を選択したあと、WSLの中で`<根>/diskN`にマウントする（§5.4と同じ処理を`install.sh`の新しい入口で行う）。起動のタスク（`mirune-boot.ps1`）が受け渡すディスクの一覧（`state.json`の`Disk`）を、複数に広げる。最後に、保存先への登録を画面で行うよう案内する（登録までをインストーラーで行うかは§11のQ4）。
- 実装：`install-windows.cmd -AddDisk`（文字のみ。`-Purpose ring|archive`、`-DiskNumber`、`-VhdPath`・`-VhdSizeGB`、`-Yes`）。インストーラーの画面には入れない。
  - マウント先とラベルは`prepare.sh slot`が決める（根`<最初のディスク>/mirune/<用途>`の下で、`/etc/fstab`にも中身のあるディレクトリにもない最初の`diskN`。ラベルは`mirune-r2`・`mirune-a3`のように最初のディスクのラベルから作る。16文字以内）。
  - フォーマットとfstabは最初のディスクと同じ処理（`Initialize-MiruneRecordingDisk`の`-Label`・`-MountPoint`・`-NoRestart`）。Linuxの環境は再起動せず、`prepare.sh mount-now`がDockerを動かす側（pid 1）とセッションの両方でマウントし、いちばん上のディレクトリの持ち主を`MIRUNE_UID`にする。`.env`に`MIRUNE_BIND_PROPAGATION=rslave`がなければ、`update.sh --include-recording`を案内する。
  - 記録は`state.json`の`Disks`（配列。最初のディスクは`Disk`）。起動のタスクは`Disk`と`Disks`のすべてをWSLに渡す。アンインストールは、追加のディスクも外し、選択に応じてWindowsのディスクに戻すかファイルを削除する。
  - 最後に、設定画面の詳細設定で登録するパス（`/srv/mirune/<用途>/diskN`）を表示する（Q4：登録はインストーラーで行わない）。
- 画面は、WSL2の録画サーバーでは「ディスクを追加」の代わりに案内を表示する（§7.1）。判別は、`disk-list`の結果の`platform: 'wsl'`（`/proc/version`に`microsoft`）か、`.env`の印による。

## 10. 段の分け方

ディスクの処理は`deploy/lib/disks.sh`、作業の実行は`guard`（§3）、APIと画面はweb（§7）、WindowsはWindowsのインストーラー（§9）が受け持つ。

## 11. 決定事項

| # | 問い | 決定 |
| --- | --- | --- |
| Q1 | USBで接続したディスク（`TRAN=usb`）を使用できるようにするか | **使用できないものとして一覧に表示する**（理由「USBで接続したディスクは使用できません」）。Windows（`installer.md` §13.6）と同じ理由（抜けると録画が停止し、ext4が壊れることがある）。この扱いは画面からの追加のみで、新規インストールの判別には適用しない |
| Q2 | フォーマットの形式 | **新規インストールと同じ`mkfs.ext4 -m 0`**。大きなファイルが中心のため`-T largefile`も候補だが、inodeが不足する例（サムネイル・字幕の小さなファイル）を避けるため、installerと揃える |
| Q3 | 初期設定ウィザードの保存先の手順にも、ディスクの追加を出すか | **出さない**（新規インストールではinstallerがディスクを準備するため）。必要になれば検討する |
| Q4 | Windowsで、保存先への登録までインストーラーが行うか | **行わない**（画面での登録を案内する）。登録はwebの確認（`probe-storage`）を通したいため |
| Q5 | 追加したディスクの取り外し（`/etc/fstab`の行の削除）を画面に出すか | **出さない**（K2の3つの操作に含まれない）。手順書で案内する |

## 12. 実機での確認事項

1. 空の仮想ディスク（シリアル番号を設定）を追加し、変換済みの保存先として画面から追加する。全録が停止しないこと、`/etc/fstab`に印つきの行が追加されること、コンテナを再作成せずにworker・web・mirakc-bの中から見えること、約1分で目印が配置されること。
2. 同じ手順で全録の録画先に追加し、mirakc-aの中から見えること（`rslave`での全録の録画先への伝播は未確認。`installer.md` §17.6-3）。局の録画先に選択して録画できること。
3. フォーマットの確認で異なる機種名を入力すると、実行できないこと。確認の画面を開いたまま、ホストで`mkfs`してから実行すると、`disk_not_blank`で中止されること。
4. シリアル番号のない仮想ディスクが「使用できません」になること。
5. VMを再起動して、追加したディスクがマウントされ、全録と変換が動作すること。ディスクを取り外して起動しても、OSが起動すること（`nofail`）と、ルートのディスクに書き込まないこと（`installer.md` §17）。
6. `guard`を作業の途中で再起動すると、20分後に行が`failed`（`disk_interrupted`）になること。
