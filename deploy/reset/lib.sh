# reset.shが使う関数（POSIX sh）。テストからも読み込む。
#
# 管理コマンドreset plan --jsonは、見やすいよう字下げ2桁で1項目1行に整形したJSONを出す：
#   {
#     "keptPrograms": 7,
#     ...
#     "lines": [
#       "  番組の記録            12,345件（...）",
#       ...
#     ]
#   }
# jqがなくても読めるよう、この形（数値は1行、文字列の配列は1要素1行）に頼って取り出す。

# $1=JSONのファイル $2=項目名。トップレベルの整数を出す（なければ0）
json_number() {
  _v=$(sed -n "s/^  \"$2\": \\([0-9][0-9]*\\).*/\\1/p" "$1" | head -n 1)
  printf '%s\n' "${_v:-0}"
}

# $1=JSONのファイル。linesの各要素を、エスケープを戻して1行ずつ出す
plan_lines() {
  awk '
    /^  "lines": \[/ { on = 1; next }
    on && /^  \]/ { on = 0 }
    on {
      line = $0
      sub(/^    "/, "", line)
      sub(/",?$/, "", line)
      gsub(/\\"/, "\"", line)
      gsub(/\\\\/, "\\", line)
      print line
    }
  ' "$1"
}

# $1=JSONのファイル。確認の一覧として使える形か（linesがあり、keptProgramsとusersが読める）
plan_is_valid() {
  grep -q '^  "lines": \[' "$1" && grep -q '^  "keptPrograms": [0-9]' "$1" && grep -q '^  "users": [0-9]' "$1"
}

# $1=入力 $2=このマシンのホスト名。前後の空白と改行を除いて、完全に一致したときだけ0
host_matches() {
  [ -n "$2" ] || return 1
  _typed=$(printf '%s' "$1" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  [ "$_typed" = "$2" ]
}

# $1=deployディレクトリ。初期化を禁止する印があれば0
no_reset_marked() {
  [ -e "$1/.no-reset" ]
}

# $1=キロバイト。空きの大きさを、1000区切り（GB = 10^9）で読みやすく（例：1.2 TB、720 GB、950 MB）
fmt_kb() {
  awk -v kb="$1" 'BEGIN {
    v = kb * 1024
    split("B KB MB GB TB PB", u, " ")
    i = 1
    while (v >= 1000 && i < 6) { v /= 1000; i++ }
    if (i == 1 || v >= 10) { printf "%d %s\n", v + 0.5, u[i] }
    else { s = sprintf("%.1f", v); sub(/\.0$/, "", s); printf "%s %s\n", s, u[i] }
  }'
}

# $1=df -Pの出力（標準入力）。空き（キロバイト）を出す
df_available_kb() {
  awk 'NR == 2 { print $4 }'
}

# 標準入力の`docker compose config <サービス>`から、コンテナ内のパス $1にマウントされるホスト側のパスを出す
volume_source() {
  awk -v target="$1" '
    $1 == "source:" { src = $2 }
    $1 == "target:" && $2 == target { print src; exit }
  '
}

# このマシンのTailscaleの名前（末尾のドットなし）。なければ失敗
tailscale_dnsname() {
  command -v tailscale >/dev/null 2>&1 || return 1
  _n=$(tailscale status --json 2>/dev/null </dev/null | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  _n=${_n%.}
  [ -n "$_n" ] || return 1
  printf '%s' "$_n"
}
