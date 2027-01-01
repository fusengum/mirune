# shellcheck shell=sh
# 録画用のディスクの判別・フォーマット・マウント（POSIX sh）。
# 新規インストール（deploy/install/install.sh、設計 docs/design/installer.md §16）と、
# 画面からのディスクの追加（guard の作業、docs/design/disk-wizard.md §4）が読み込む。
#
# 読み込む側が定義しておくもの：say、warn、die、run_priv（rootならそのまま実行する）、fs_path、dev_path、human_bytes。
# 差し替えられる環境変数：INSTALL_FS_ROOT（fs_path）、INSTALL_DEV_ROOT（dev_path）、INSTALL_DISK_BASE（マウント先の既定の置き場）、
# DISK_FSTAB_MARK（/etc/fstab に足す印の注釈。既定は FSTAB_MARK）。

kind_label() {
  case "$1" in
    ssd) printf 'SSD' ;;
    hdd) printf 'HDD' ;;
    *) printf '不明' ;;
  esac
}

# --- 録画用のディスクの用意（docs/design/installer.md §16） -------------------------------------------

FSTAB_MARK='# Miruneのインストーラーが足しました（docs/design/installer.md §16）'
# 画面から追加したディスクの印（docs/design/disk-wizard.md §5.4）。guard の作業が DISK_FSTAB_MARK に設定する
FSTAB_MARK_WIZARD='# Miruneの画面から追加しました（docs/design/disk-wizard.md）'
# 候補にする大きさの下限（32 GiB。USBメモリのように小さいものを出さない）
DISK_MIN_BYTES=34359738368

# /etc/fstab にある、マウントの元の書き方（UUID=…、/dev/…、LABEL=…）を空白で囲んで出す
fstab_sources() {
  printf ' '
  awk '!/^[[:space:]]*#/ && NF >= 2 { printf "%s ", $1 }' "$(fs_path /etc/fstab)" 2>/dev/null || true
}

# $1=マウント先。/etc/fstab にあれば成功
fstab_has_target() {
  awk -v t="$1" '!/^[[:space:]]*#/ && $2 == t { found = 1 } END { exit !found }' "$(fs_path /etc/fstab)" 2>/dev/null
}

# 録画用のディスクの候補。1行1つ：分け|デバイス|ディスク|容量|型式|ファイルシステム|UUID|種類|仮想|理由
#   分け：mount（マウントしていない、ext4・xfs・btrfsのもの）、blank（何も入っていないディスク）、show（見せるだけ。理由を添える）
#   種類：ssd / hdd / unknown。仮想：仮想ディスクなら1
# OSのディスク、LVM・RAID・暗号化の部品、読み取り専用、取り外せるもの、小さいものは出さない
disk_candidates() {
  lsblk -b -P -o NAME,PKNAME,TYPE,ROTA,RO,RM,SIZE,MOUNTPOINT,MODEL,FSTYPE,UUID,PTTYPE,LABEL,PARTUUID,PARTLABEL 2>/dev/null </dev/null |
    awk -v min="$DISK_MIN_BYTES" -v srcs="$(fstab_sources)" '
    {
      delete f
      rest = $0
      while (match(rest, /[A-Z]+="[^"]*"/)) {
        pair = substr(rest, RSTART, RLENGTH)
        eq = index(pair, "=")
        f[substr(pair, 1, eq - 1)] = substr(pair, eq + 2, length(pair) - eq - 2)
        rest = substr(rest, RSTART + RLENGTH)
      }
      n++
      name[n] = f["NAME"]; pk[n] = f["PKNAME"]; type[n] = f["TYPE"]; rota[n] = f["ROTA"]; ro[n] = f["RO"]; rm[n] = f["RM"]
      size[n] = f["SIZE"]; mp[n] = f["MOUNTPOINT"]; model[n] = f["MODEL"]; fs[n] = f["FSTYPE"]; uuid[n] = f["UUID"]; pt[n] = f["PTTYPE"]
      label[n] = f["LABEL"]; puuid[n] = f["PARTUUID"]; plabel[n] = f["PARTLABEL"]
      idx[f["NAME"]] = n
    }
    function classify(j, d) {
      if (mp[j] != "") return "show|mounted:" mp[j]
      if (fs[j] ~ /^(ext4|xfs|btrfs)$/ && uuid[j] != "") {
        # /etc/fstab の元の書き方は、UUID=、LABEL=、PARTUUID=、PARTLABEL=、/dev/名前、/dev/disk/by-*/…のどれでもよい
        if (index(srcs, " UUID=" uuid[j] " ") || index(srcs, " /dev/" name[j] " ") || index(srcs, " /dev/disk/by-uuid/" uuid[j] " ") ||
            (label[j] != "" && (index(srcs, " LABEL=" label[j] " ") || index(srcs, " /dev/disk/by-label/" label[j] " "))) ||
            (puuid[j] != "" && (index(srcs, " PARTUUID=" puuid[j] " ") || index(srcs, " /dev/disk/by-partuuid/" puuid[j] " "))) ||
            (plabel[j] != "" && (index(srcs, " PARTLABEL=" plabel[j] " ") || index(srcs, " /dev/disk/by-partlabel/" plabel[j] " ")))) return "show|fstab"
        return "mount|"
      }
      if (fs[j] == "") return "show|nofs"
      return "show|otherfs:" fs[j]
    }
    END {
      for (i = 1; i <= n; i++) {
        r = i; guard = 0
        while (pk[r] != "" && (pk[r] in idx) && guard < 8) { r = idx[pk[r]]; guard++ }
        top[i] = r
        if (pk[i] != "" && (pk[i] in idx)) kids[idx[pk[i]]]++
        if (mp[i] == "/" || mp[i] ~ /^\/boot(\/|$)/ || mp[i] == "[SWAP]" || fs[i] == "swap") os[r] = 1
        if (type[i] ~ /^(lvm|crypt|md|raid)/ || fs[i] ~ /^(LVM2_member|linux_raid_member|crypto_LUKS|zfs_member|bcache|ddf_raid_member|isw_raid_member)$/) cx[r] = 1
      }
      for (i = 1; i <= n; i++) {
        if (type[i] != "disk") continue
        if (name[i] ~ /^(loop|zram|sr|fd|nbd|ram)/) continue
        if ((i in os) || (i in cx) || ro[i] == "1" || rm[i] == "1" || size[i] + 0 < min + 0) continue
        virt = (name[i] ~ /^(vd|xvd)/ || model[i] ~ /(QEMU|VMware|VIRTUAL|Virtual|Msft)/) ? 1 : 0
        if (rota[i] == "0") kind = "ssd"
        else if (rota[i] == "1" && !virt) kind = "hdd"
        else kind = "unknown"
        tail = "|" kind "|" virt
        if (!(i in kids)) {
          if (fs[i] == "" && pt[i] == "" && mp[i] == "") { print "blank|" name[i] "|" name[i] "|" size[i] "|" model[i] "||" tail "|"; continue }
          if (fs[i] == "") { print "show|" name[i] "|" name[i] "|" size[i] "|" model[i] "||" tail "|ptonly"; continue }
          c = classify(i)
          split(c, cc, "|")
          print cc[1] "|" name[i] "|" name[i] "|" size[i] "|" model[i] "|" fs[i] "|" uuid[i] tail "|" cc[2]
          continue
        }
        for (j = 1; j <= n; j++) {
          if (j == i || top[j] != i || type[j] != "part") continue
          # 読み取り専用のパーティション（ディスクは書けるもの）も出さない
          if (ro[j] == "1") continue
          c = classify(j)
          split(c, cc, "|")
          print cc[1] "|" name[j] "|" name[i] "|" size[j] "|" model[i] "|" fs[j] "|" uuid[j] tail "|" cc[2]
        }
      }
    }'
}

# $1=disk_candidatesの1行。利用者に見せる説明（デバイス、ファイルシステム、容量、型式、種類）
disk_describe() {
  printf '%s\n' "$1" | {
    IFS='|' read -r _c _dev _disk _size _model _fs _uuid _kind _virt _why
    _t="/dev/$_dev"
    [ -z "$_fs" ] || _t="$_t（$_fs）"
    _t="$_t、容量$(human_bytes "$_size")"
    [ -z "$_model" ] || _t="$_t、$_model"
    if [ "$_virt" = 1 ]; then
      _t="$_t、仮想ディスク（HDDかSSDか判別できません。録画には、HDDの上に作成した仮想ディスクを使用してください）"
    else
      _t="$_t、$(kind_label "$_kind")"
    fi
    printf '%s' "$_t"
  }
}

# $1=理由（disk_candidatesの最後の欄）。見せるだけのディスクの理由
disk_reason() {
  case "$1" in
    fstab) printf '/etc/fstab に記述されています（現在はマウントされていません）' ;;
    nofs) printf 'ファイルシステムがありません' ;;
    ptonly) printf 'パーティションの表のみがあります（空にするには手順書3.3）' ;;
    otherfs:*) printf '%s（Linuxの所有者と権限を持てないため、録画には使用できません）' "${1#otherfs:}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# $1=ディスクの名前。1つ目のパーティションの名前（sdc → sdc1、nvme0n1 → nvme0n1p1）
partition_name() {
  case "$1" in
    *[0-9]) printf '%sp1' "$1" ;;
    *) printf '%s1' "$1" ;;
  esac
}

# マウント先にする場所（/srv/mirune/disk1 など）。/etc/fstab になく、ないか空のディレクトリで、$1（空白区切り）にないもの。
# $2=置き場の親（省略すると INSTALL_DISK_BASE、それもなければ /srv/mirune）
next_mountpoint() {
  _base=${2:-${INSTALL_DISK_BASE:-/srv/mirune}}
  _base=${_base%/}
  _n=1
  while :; do
    _mp=$_base/disk$_n
    if ! fstab_has_target "$_mp" && ! case " $1 " in *" $_mp "*) true ;; *) false ;; esac &&
      { [ ! -e "$_mp" ] || { [ -d "$_mp" ] && [ -z "$(ls -A "$_mp" 2>/dev/null)" ]; }; }; then
      printf '%s' "$_mp"
      return 0
    fi
    _n=$((_n + 1))
  done
}

# $1=ファイルシステム。/etc/fstab のオプションとfsckの順（nofailで、ディスクが外れていてもOSが起動する）
fstab_options() {
  case "$1" in
    ext4) printf 'defaults,nofail,noatime 2' ;;
    *) printf 'defaults,nofail 0' ;;
  esac
}

# 管理者の権限で実行し、出力をそのまま返す（表示しない。読むだけのコマンドに使う）
run_priv_quiet() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}

# $1=デバイス $2=UUID $3=ファイルシステム $4=マウント先。/etc/fstab に印と行を足し、マウントする。
# 同じUUIDかマウント先がすでにあれば足さない。足す行の確かめ（findmnt --verify）に通らなければ何も変えない。
# マウントに失敗したら、/etc/fstab を元に戻して止まる（元に戻したあとも、systemdに知らせる）
add_fstab_and_mount() {
  _fstab=$(fs_path /etc/fstab)
  if grep -qs -e "^UUID=$2[[:space:]]" -e "^/dev/disk/by-uuid/$2[[:space:]]" "$_fstab"; then
    say "  $1 は、/etc/fstab にすでに記述されています（追加しません）。"
    return 0
  fi
  if fstab_has_target "$4"; then
    die "$4 は、/etc/fstab にすでにあります。何も変更せずに停止します。"
  fi
  # shellcheck disable=SC2046 # 「オプション fsck」を分ける
  set -- "$1" "$2" "$3" "$4" $(fstab_options "$3")
  _line="UUID=$2 $4 $3 $5 0 $6"
  _only=$(mktemp)
  _new=$(mktemp)
  printf '%s\n' "$_line" >"$_only"
  run_priv install -d -m 0755 "$4" || { rm -f "$_only" "$_new"; die "$4 を作成できませんでした。"; }
  if command -v findmnt >/dev/null 2>&1 && ! findmnt --verify --tab-file "$_only" >/dev/null 2>&1 </dev/null; then
    rm -f "$_only" "$_new"
    die "/etc/fstab に追加する行（$_line）の確認に通りませんでした。/etc/fstab は変更していません。"
  fi
  if [ -f "$_fstab" ]; then cat "$_fstab" >"$_new"; fi
  # 最後の行に改行がなければ足す
  if [ -s "$_new" ] && [ "$(tail -c 1 "$_new" | od -An -c | tr -d ' ')" != '\n' ]; then printf '\n' >>"$_new"; fi
  printf '%s\n%s\n' "${DISK_FSTAB_MARK:-$FSTAB_MARK}" "$_line" >>"$_new"
  if [ -f "$_fstab" ]; then
    run_priv cp -p "$_fstab" "$_fstab.mirune.bak" || { rm -f "$_only" "$_new"; die '/etc/fstab の写しを作成できませんでした。何も変更していません。'; }
  fi
  run_priv install -m 0644 "$_new" "$_fstab" || { rm -f "$_only" "$_new"; die '/etc/fstab の書き込みに失敗しました。'; }
  rm -f "$_only" "$_new"
  say "  /etc/fstab に追加しました：$_line"
  # systemdに/etc/fstabの変わりを知らせる。知らせないと、前に同じ場所にあったディスクのmountの単位が残り、
  # 新しいマウントを外されたり、次の起動で古い行のままマウントされたりする（アンインストールのあとの入れ直しなど）。
  # GPUのデバイスはcompose.local.ymlに明記するので（docs/design/installer.md §12の4）、daemon-reloadで動作中の変換がGPUを見失うことはない。
  # 録画用のディスクを用意するのは、Miruneのコンテナを起こす前
  run_priv systemctl daemon-reload </dev/null || warn 'systemctl daemon-reloadに失敗しました。次の起動でマウントされないときは、sudo systemctl daemon-reloadを実行してください。'
  if ! run_priv mount "$4"; then
    if [ -f "$_fstab.mirune.bak" ]; then
      run_priv install -m 0644 "$_fstab.mirune.bak" "$_fstab" || true
    else
      run_priv rm -f "$_fstab" || true
    fi
    run_priv systemctl daemon-reload </dev/null || true
    die "$1 を $4 にマウントできませんでした。/etc/fstab は元の内容に復元しました。"
  fi
  say "  $1 を $4 にマウントしました。"
}

# $1=ディスクの名前。format_blank_diskの途中で失敗したとき、切ったパーティションの表を消して、何も入っていないディスクに戻す
# （戻さないと「パーティションの表だけがあるディスク」になり、インストーラーが録画に使えるディスクとして出さなくなる）。
# 直前まで、署名のない空のディスクだと確かめてあるので、消してよい
_rollback_blank_disk() {
  run_priv wipefs -a "/dev/$1" >/dev/null 2>&1 </dev/null || warn "/dev/$1 のパーティションの表を削除できませんでした。手順書3.3の手順で空にしてください。"
}

# $1=ディスクの名前 $2=ラベル。空のディスクにGPTのパーティションを1つ切り、ext4にする。パーティションの名前をFORMATTED_PARTに入れる。
# 直前に、空の候補であること（lsblk）と、署名がないこと（wipefs）を確かめ直し、違えば何もせずに止まる
format_blank_disk() {
  _row=$(disk_candidates | awk -F'|' -v d="$1" '$1 == "blank" && $2 == d { print; exit }')
  [ -n "$_row" ] || die "$1 は、未使用のディスクではなくなりました。何もせずに停止します。"
  [ -e "$(dev_path "/dev/$1")" ] || die "/dev/$1 が見つかりません。何もせずに停止します。"
  _sig=$(run_priv_quiet wipefs -n -i -O TYPE "/dev/$1" 2>/dev/null </dev/null) || die "/dev/$1 の中を確認できませんでした。何もせずに停止します。"
  if [ -n "$(printf '%s' "$_sig" | tr -d '[:space:]')" ]; then
    die "/dev/$1 に、ファイルシステムかパーティションの印が見つかりました（$(printf '%s' "$_sig" | tr '\n' ' ')）。削除せずに停止します。"
  fi
  say "  /dev/$1 にパーティションを1つ切ります（GPT）。"
  printf 'label: gpt\n,,L\n' | run_priv sfdisk --quiet "/dev/$1" || { _rollback_blank_disk "$1"; die "/dev/$1 にパーティションを作成できませんでした。未使用の状態に戻しました。"; }
  run_priv partprobe "/dev/$1" </dev/null || true
  run_priv udevadm settle </dev/null || sleep 2
  _part=$(partition_name "$1")
  _i=0
  while [ ! -e "$(dev_path "/dev/$_part")" ] && [ "$_i" -lt 5 ]; do
    sleep 1
    _i=$((_i + 1))
  done
  [ -e "$(dev_path "/dev/$_part")" ] || { _rollback_blank_disk "$1"; die "/dev/$_part が見つかりません。パーティションを作成する前の、未使用の状態に戻しました。もう一度実行してください。"; }
  say "  /dev/$_part をext4にフォーマットします（ラベル$2。大きなディスクでは数分かかります）。"
  run_priv mkfs.ext4 -q -L "$2" -m 0 "/dev/$_part" </dev/null || { _rollback_blank_disk "$1"; die "/dev/$_part をフォーマットできませんでした。パーティションを作成する前の、未使用の状態に戻しました。もう一度実行してください。"; }
  # shellcheck disable=SC2034 # install.shのprepare_disksが読む
  FORMATTED_PART=$_part
}

# ディスクを特定する鍵（docs/design/disk-wizard.md §5.1）。1行1ディスク：名前|鍵|シリアル番号|接続|状態
#   鍵：WWNがあれば wwn:<WWN>、なければ serial:<シリアル番号>（小文字、前後の空白を除く）。どちらもなければ空
#   接続：lsblk の TRAN（sata・nvme・usb など。不明なら空）。HOTPLUG=1 で TRAN が空なら hotplug
#   状態：ok、no-id（鍵がない）、duplicate-id（同じ鍵のディスクがほかにもある）
# デバイス名（sdb）は起動や抜き差しで入れ替わるため、鍵にしない
disk_identities() {
  lsblk -b -P -d -o NAME,TYPE,WWN,SERIAL,TRAN,HOTPLUG 2>/dev/null </dev/null | awk '
    function trim(v) { sub(/^[[:space:]]+/, "", v); sub(/[[:space:]]+$/, "", v); return v }
    {
      delete f
      rest = $0
      while (match(rest, /[A-Z]+="[^"]*"/)) {
        pair = substr(rest, RSTART, RLENGTH)
        eq = index(pair, "=")
        f[substr(pair, 1, eq - 1)] = substr(pair, eq + 2, length(pair) - eq - 2)
        rest = substr(rest, RSTART + RLENGTH)
      }
      if (f["TYPE"] != "disk") next
      n++
      name[n] = f["NAME"]
      wwn = tolower(trim(f["WWN"])); ser = trim(f["SERIAL"])
      if (wwn != "") key[n] = "wwn:" wwn
      else if (ser != "") key[n] = "serial:" tolower(ser)
      else key[n] = ""
      serial[n] = ser
      tran[n] = trim(f["TRAN"])
      if (tran[n] == "" && f["HOTPLUG"] == "1") tran[n] = "hotplug"
      if (key[n] != "") count[key[n]]++
    }
    END {
      for (i = 1; i <= n; i++) {
        st = "ok"
        if (key[i] == "") st = "no-id"
        else if (count[key[i]] > 1) st = "duplicate-id"
        printf "%s|%s|%s|%s|%s\n", name[i], key[i], serial[i], tran[i], st
      }
    }'
}
