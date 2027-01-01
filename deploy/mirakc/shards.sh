# mirakc A の entrypoint の、チューナー別のmirakcの形の部分（POSIX sh。entrypoint.sh が読み込む）。
# 全録用のチューナーごとに mirakc を 1 つ動かし、反映では中身が変わったチューナー別のmirakcだけを起こし直す
# （docs/design/timeshift-hot-change.md §4.4、§4.5）。状態ディレクトリの形は lib.sh の先頭。
#
# entrypoint.sh の変数と関数（STATE_DIR、SHARDS_DIR、RUN_DIR、start_mirakc、stop_mirakc、finish_log、
# recover_from_crash_loop、handle_pcscd_request など）を使う。
# 消すパスは ${SHARDS_DIR:?} の形にし、変数が空のまま根に近いパスを消すことがないようにする。

# 入れ替えた直後のチューナー別のmirakc がすぐ落ちたとき、チューナー別のmirakcの見張りがこの終了コードで終わり、根に戻しを頼む
SHARD_ROLLBACK_EXIT=75

shard_pid_file() {
  printf '%s/%s.pid' "$RUN_DIR" "$1"
}

# 動いているチューナー別のmirakcの見張りの名前
running_shards() {
  for f in "$RUN_DIR"/*.pid; do
    [ -f "$f" ] || continue
    basename "$f" .pid
  done
  return 0
}

# チューナー別のmirakcの見張りすべてに止める合図を送る（待たない）。止める合図（on_term）から呼ぶ
signal_shards() {
  for f in "$RUN_DIR"/*.pid; do
    [ -f "$f" ] || continue
    kill -TERM "$(cat "$f")" 2>/dev/null
  done
  return 0
}

# shellcheck disable=SC2329 # チューナー別のmirakcの見張りの trap（TERM、INT）から呼ばれる
shard_on_term() {
  stopping=1
  [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null
}

# チューナー別のmirakcの見張り。チューナー別のmirakcの状態ディレクトリを相手に、mirakc を起こし、落ちたら起こし直し、記録をバックアップする
# （1 プロセスの形と同じ処理。設定の反映と pcscd は根が受ける）。
# 止める合図で mirakc を止めて終わる（終了コード 0）。入れ替えた直後（$2=1）の mirakc が ROLLBACK_WINDOW より
# 早く終わったら、SHARD_ROLLBACK_EXIT で終わって根に戻しを頼む。$1=チューナー別のmirakc $2=入れ替えた直後か $3=コンテナの起動か
run_shard() {
  SHARD_NAME="$1"
  fresh="$2"
  first="$3"
  STATE_DIR="$SHARDS_DIR/$SHARD_NAME"
  DATA_ERRORS="$STATE_DIR/.data-errors"
  LOG_FIFO="$STATE_DIR/.mirakc-log.fifo"
  pid=""
  logpid=""
  stopping=0
  crashes=0
  repair_round=0
  started=$(date +%s)
  STOP_STATUS=""
  trap shard_on_term TERM INT
  # 設定の epg.cache-dir（shards/<名前>/epg）は存在しなければ mirakc が起動しない
  mkdir -p "$STATE_DIR/epg"
  while [ "$stopping" = 0 ]; do
    plan="$STATE_DIR/current/ring-plan.tsv"
    if ! ring_storage_ready; then
      sleep "$POLL_INTERVAL"
      continue
    fi
    prepare_ring "$plan" || log "[$SHARD_NAME] リングを用意できない"
    repair_data_files "$plan" 1 "" 0
    [ "$stopping" = 0 ] || break
    start_mirakc
    started=$(date +%s)
    last_backup=0
    log "[$SHARD_NAME] mirakc を起動した pid=$pid"
    hang_reset
    api_port="$(config_port "$STATE_DIR/current/config.yml")"
    if [ "$first" = 1 ]; then
      first=0
      write_restart_result start "" "" "コンテナの起動"
    fi
    while [ "$stopping" = 0 ] && kill -0 "$pid" 2>/dev/null; do
      now=$(date +%s)
      uptime=$((now - started))
      # 落ち着いて動いたら、続けて落ちた数と立て直しの段を戻す
      if [ "$uptime" -ge "$CRASH_WINDOW" ]; then
        crashes=0
        repair_round=0
      fi
      # 動き続けている間に、検査に通った記録をバックアップする
      if [ "$uptime" -ge "$BACKUP_AFTER" ] && [ $((now - last_backup)) -ge "$BACKUP_INTERVAL" ]; then
        last_backup=$now
        backup_data_files "$plan"
      fi
      # API が応えなくなった mirakc は終わらせる（あとは自分で終わったときと同じ道で起こし直す）
      if mirakc_hung "$api_port" "$uptime"; then hang_kill "$pid"; fi
      sleep "$POLL_INTERVAL"
    done
    [ "$stopping" = 0 ] || break

    # 止める合図ではなく、mirakc が自分で終わった
    wait "$pid" 2>/dev/null
    status=$?
    pid=""
    finish_log
    runtime=$(($(date +%s) - started))
    log "[$SHARD_NAME] mirakc が終了した status=$status（動いた時間 $runtime 秒）"
    write_restart_result crash "$status" "$runtime" ""
    if [ "$fresh" = 1 ] && [ "$runtime" -lt "$ROLLBACK_WINDOW" ]; then
      log "[$SHARD_NAME] 入れ替えた設定ですぐ落ちた。戻しを頼む"
      exit "$SHARD_ROLLBACK_EXIT"
    fi
    fresh=0
    if [ "$runtime" -lt "$CRASH_WINDOW" ]; then
      crashes=$((crashes + 1))
    else
      crashes=0
      repair_round=0
    fi
    if [ "$crashes" -ge "$CRASH_LIMIT" ]; then
      crashes=0
      recover_from_crash_loop
    fi
    sleep "$RESTART_DELAY"
  done
  uptime=$(($(date +%s) - started))
  stop_mirakc
  if [ -f "$STATE_DIR/stop-reason" ]; then
    reason="$(cat "$STATE_DIR/stop-reason")"
    rm -f "${STATE_DIR:?}/stop-reason"
    write_restart_result "$reason" "$STOP_STATUS" "$uptime" "設定の反映"
  fi
  exit 0
}

# チューナー別のmirakcの見張りを起こす。$1=チューナー別のmirakc $2=入れ替えた直後か $3=コンテナの起動か
start_shard() {
  mkdir -p "$RUN_DIR"
  # 前のコンテナの pid が残っていても、別のプロセスを終わらせない
  rm -f "${SHARDS_DIR:?}/$1/.mirakc.pid"
  (run_shard "$1" "$2" "$3") &
  printf '%s\n' "$!" >"$(shard_pid_file "$1")"
}

# 見張りが先に消えて（強制終了、OOM）残った mirakc を終わらせる。残したまま起こし直すと、2 つの mirakc が
# 同じリングに書いて壊れる。見張りが自分で終わったときは、pid のファイルは消えている（finish_log）。$1=チューナー別のmirakc
kill_orphan_mirakc() {
  _orphan="$(cat "$SHARDS_DIR/$1/.mirakc.pid" 2>/dev/null)"
  rm -f "${SHARDS_DIR:?}/$1/.mirakc.pid"
  [ -n "$_orphan" ] && kill -0 "$_orphan" 2>/dev/null || return 0
  log "[$1] 見張りのなくなった mirakc を終わらせる（pid $_orphan）"
  kill_mirakc "$_orphan"
}

# チューナー別のmirakcの見張りを止め、終わるのを待つ。$1=チューナー別のmirakc $2=止める理由（restart-*.result に残す。空なら残さない）
stop_shard() {
  [ -n "$1" ] || return 0
  f="$(shard_pid_file "$1")"
  [ -f "$f" ] || return 0
  p="$(cat "$f")"
  [ -n "${2:-}" ] && printf '%s\n' "$2" >"$SHARDS_DIR/$1/stop-reason"
  kill -TERM "$p" 2>/dev/null
  i=0
  while kill -0 "$p" 2>/dev/null && [ "$i" -lt $((SHARD_STOP_TIMEOUT * 10)) ]; do
    sleep 0.1
    i=$((i + 1))
  done
  if kill -0 "$p" 2>/dev/null; then
    log "[$1] 見張りが止まらないので終わらせる"
    kill -KILL "$p" 2>/dev/null
  fi
  wait "$p" 2>/dev/null
  kill_orphan_mirakc "$1"
  rm -f "$f"
  rm -f "${SHARDS_DIR:?}/$1/stop-reason"
}

stop_all_shards() {
  for name in $(running_shards); do
    stop_shard "$name" "${1:-}"
  done
}

# チューナー別のmirakcの設定を入れ替える（current/ を previous/ に、$2 を current/ に）。$1=チューナー別のmirakc
promote_shard() {
  [ -n "$1" ] || return 1
  d="${SHARDS_DIR:?}/$1"
  mkdir -p "$d"
  rm -rf "${d:?}/previous" "${d:?}/rejected"
  [ -d "$d/current" ] && mv "$d/current" "$d/previous"
  mv "$2" "$d/current"
}

# next/ のチューナー別のmirakcの一覧を反映する（docs/design/timeshift-hot-change.md §4.5）。中身が変わるチューナー別のmirakcとなくなるチューナー別のmirakcを止め、外れた局のリングを orphan/ に移し、
# 変わるチューナー別のmirakcの設定を入れ替えて起こす。変わらないチューナー別のmirakcには触らない。
# MIGRATE=1 は 1 プロセスの形からの移行（mirakc はすでに止めてある。1 プロセスの設定は previous/ に残す）。
# 使えない設定なら退けて 1 を返す（移行なら NEXT_MODE=single にして 1 プロセスの形に戻す）
apply_layout() {
  next="${STATE_DIR:?}/next"
  rm -f "$STATE_DIR/reload"
  if ! validate_layout "$next"; then
    rm -rf "${STATE_DIR:?}/rejected"
    mv "$next" "$STATE_DIR/rejected"
    write_result failed "チューナーごとの全録の設定を使えない"
    log "チューナー別のmirakcの設定を使えないので退けた"
    [ "${MIGRATE:-0}" = 1 ] && NEXT_MODE=single
    MIGRATE=0
    return 1
  fi
  old_names="$(layout_names "$STATE_DIR/layout.tsv")"
  new_names="$(layout_names "$next/layout.tsv")"
  changed=""
  for name in $new_names; do
    if ! in_list "$name" "$old_names" || ! same_shard "$next/shards/$name" "$SHARDS_DIR/$name/current"; then
      changed="$changed $name"
    fi
  done
  removed=""
  for name in $old_names; do
    in_list "$name" "$new_names" || removed="$removed $name"
  done
  log "チューナー別のmirakcを反映する（変わる：${changed:- なし}、なくなる：${removed:- なし}）"

  for name in $changed $removed; do
    stop_shard "$name" reload
  done

  # 外れた局のリング：全チューナー別のmirakc（移行なら 1 プロセスの設定）を合わせて比べる。チューナー別のmirakcの間を移る局は外れない
  mkdir -p "$RUN_DIR"
  if [ "${MIGRATE:-0}" = 1 ] && [ -f "$STATE_DIR/current/ring-plan.tsv" ]; then
    cp "$STATE_DIR/current/ring-plan.tsv" "$RUN_DIR/old-plan.tsv"
  else
    union_plans "$SHARDS_DIR" "$old_names" current >"$RUN_DIR/old-plan.tsv"
  fi
  union_plans "$next/shards" "$new_names" >"$RUN_DIR/new-plan.tsv"
  orphan_rings "$RUN_DIR/new-plan.tsv" "$RUN_DIR/old-plan.tsv"

  for name in $changed; do
    promote_shard "$name" "$next/shards/$name"
  done

  if [ "${MIGRATE:-0}" = 1 ]; then
    rm -rf "${STATE_DIR:?}/previous"
    [ -d "$STATE_DIR/current" ] && mv "$STATE_DIR/current" "$STATE_DIR/previous"
    from=single
  else
    from=shards
  fi
  MIGRATE=0
  # チューナー別のmirakcの一覧は、ない時間ができないように置き換える（前の一覧は写しで残す）
  if [ -f "$STATE_DIR/layout.tsv" ]; then
    cp "$STATE_DIR/layout.tsv" "$STATE_DIR/previous-layout.tsv"
  else
    rm -f "$STATE_DIR/previous-layout.tsv"
  fi
  mv -f "$next/layout.tsv" "$STATE_DIR/layout.tsv"
  rm -rf "${next:?}"
  printf 'from=%s\nat=%s\n' "$from" "$(date +%s)" >"$STATE_DIR/.last-reload"
  # shellcheck disable=SC2086 # チューナー別のmirakcの名前（英数字と _ -）を 1 行ずつに分ける
  printf '%s\n' $changed >"$STATE_DIR/.last-changed"
  # shellcheck disable=SC2086
  printf '%s\n' $removed >"$STATE_DIR/.last-removed"

  # コンテナの起動のときの最初の反映（next/ だけがあった）なら、起動の印も残す
  for name in $changed; do
    start_shard "$name" 1 "$first_start"
  done
  write_result started "反映した設定でチューナーごとの全録を起動した（起こし直したもの：${changed:- なし}）"
  return 0
}

# 入れ替えた直後のチューナー別のmirakc がすぐ落ちたとき、その反映で入れ替えたチューナー別のmirakcをまとめて 1 つ前へ戻す（docs/design/timeshift-hot-change.md §4.5）。
# 1 つのチューナー別のmirakcだけを戻すと、チューナー別のmirakcの間を移った局のリングに 2 つの mirakc が書くことがあるため。
# 移行の直後なら、チューナー別のmirakcをすべて止めて 1 プロセスの形に戻す（NEXT_MODE=single）。$1=落ちたチューナー別のmirakc。戻せなければ 1
rollback_layout() {
  [ -f "$STATE_DIR/.last-reload" ] || return 1
  changed="$(cat "$STATE_DIR/.last-changed" 2>/dev/null)"
  in_list "$1" "$changed" || return 1
  from="$(sed -n 's/^from=//p' "$STATE_DIR/.last-reload")"
  # 戻し先がなければ戻さない（初めてのチューナー別のmirakcの一覧。1 プロセスの形の rollback_to_previous と同じく、起こし直す）
  if [ "$from" = single ]; then
    [ -f "$STATE_DIR/previous/config.yml" ] || return 1
  else
    [ -f "$STATE_DIR/previous-layout.tsv" ] || return 1
  fi
  removed="$(cat "$STATE_DIR/.last-removed" 2>/dev/null)"
  rm -f "$STATE_DIR/.last-reload" "$STATE_DIR/.last-changed" "$STATE_DIR/.last-removed"
  mkdir -p "$RUN_DIR"
  union_plans "$SHARDS_DIR" "$changed" current >"$RUN_DIR/rejected-plan.tsv"

  if [ "$from" = single ]; then
    stop_all_shards
    for name in $(layout_names "$STATE_DIR/layout.tsv"); do
      d="${SHARDS_DIR:?}/$name"
      rm -rf "${d:?}/rejected"
      [ -d "$d/current" ] && mv "$d/current" "$d/rejected"
    done
    rm -f "$STATE_DIR/layout.tsv" "$STATE_DIR/previous-layout.tsv"
    rm -rf "${STATE_DIR:?}/current"
    mv "$STATE_DIR/previous" "$STATE_DIR/current"
    orphan_rings "$STATE_DIR/current/ring-plan.tsv" "$RUN_DIR/rejected-plan.tsv"
    write_result failed "チューナーごとの全録の設定で mirakc が起動しなかったので、1 つ前の設定に戻した"
    log "チューナー別のmirakcの形から、1 つ前の 1 プロセスの形に戻した"
    # 戻した設定は「反映した直後」ではない（起こしたときに started で上書きしない）
    fresh=0
    NEXT_MODE=single
    return 0
  fi

  for name in $changed; do
    stop_shard "$name" ""
  done
  for name in $changed; do
    d="${SHARDS_DIR:?}/$name"
    rm -rf "${d:?}/rejected"
    [ -d "$d/current" ] && mv "$d/current" "$d/rejected"
    [ -d "$d/previous" ] && mv "$d/previous" "$d/current"
  done
  if [ -f "$STATE_DIR/previous-layout.tsv" ]; then
    mv "$STATE_DIR/previous-layout.tsv" "$STATE_DIR/layout.tsv"
  else
    rm -f "$STATE_DIR/layout.tsv"
  fi
  restored="$(layout_names "$STATE_DIR/layout.tsv")"
  union_plans "$SHARDS_DIR" "$restored" current >"$RUN_DIR/restored-plan.tsv"
  orphan_rings "$RUN_DIR/restored-plan.tsv" "$RUN_DIR/rejected-plan.tsv"
  for name in $changed $removed; do
    in_list "$name" "$restored" || continue
    [ -f "$(shard_pid_file "$name")" ] || start_shard "$name" 0 0
  done
  # shellcheck disable=SC2086
  list="$(printf '%s ' $changed)"
  write_result failed "チューナーごとの全録の設定で mirakc が起動しなかったので、1 つ前の設定に戻した（$list）"
  log "入れ替えたチューナー別のmirakcを 1 つ前の設定に戻した（$list）"
  return 0
}

# チューナー別のmirakcの見張りが終わっていたら、戻しを頼まれていれば戻し、そうでなければ起こし直す
check_shards() {
  for name in $(running_shards); do
    f="$(shard_pid_file "$name")"
    [ -f "$f" ] || continue
    p="$(cat "$f")"
    kill -0 "$p" 2>/dev/null && continue
    wait "$p" 2>/dev/null
    code=$?
    kill_orphan_mirakc "$name"
    rm -f "$f"
    if [ "$code" = "$SHARD_ROLLBACK_EXIT" ]; then
      rollback_layout "$name" && return 0
      log "[$name] 戻し先がないので、そのまま起こし直す"
    else
      log "[$name] 見張りが終わった（$code）。起こし直す"
    fi
    start_shard "$name" 0 0
  done
  return 0
}

# チューナー別のmirakcの形から 1 プロセスの形に戻す（next/config.yml の反映を受けたとき）。チューナー別のmirakcをすべて止め、外れた局のリングを
# 移してから、1 プロセスの設定を入れ替える。使えない設定ならチューナー別のmirakcの形のまま起こし直して 1 を返す
demote_to_single() {
  log "1 プロセスの設定の反映を受けた。チューナー別のmirakcをすべて止める"
  names="$(layout_names "$STATE_DIR/layout.tsv")"
  if ! validate_ring_plan "$STATE_DIR/next/ring-plan.tsv"; then
    rm -rf "${STATE_DIR:?}/rejected"
    mv "$STATE_DIR/next" "$STATE_DIR/rejected"
    write_result failed "ring-plan を使えない"
    return 1
  fi
  stop_all_shards reload
  mkdir -p "$RUN_DIR"
  union_plans "$SHARDS_DIR" "$names" current >"$RUN_DIR/old-plan.tsv"
  orphan_rings "$STATE_DIR/next/ring-plan.tsv" "$RUN_DIR/old-plan.tsv"
  rm -rf "${STATE_DIR:?}/current"
  promote_next || return 1
  fresh=1
  rm -f "$STATE_DIR/layout.tsv" "$STATE_DIR/previous-layout.tsv"
  rm -f "$STATE_DIR/.last-reload" "$STATE_DIR/.last-changed" "$STATE_DIR/.last-removed"
  NEXT_MODE=single
  return 0
}

# チューナー別のmirakcの形で動かす。止める合図でチューナー別のmirakcをすべて止めて終わる。1 プロセスの形に戻るときは NEXT_MODE=single で戻る
run_shards() {
  NEXT_MODE=""
  if [ -f "$STATE_DIR/next/layout.tsv" ] && { [ "${MIGRATE:-0}" = 1 ] || [ ! -f "$STATE_DIR/layout.tsv" ]; }; then
    apply_layout
    [ -z "$NEXT_MODE" ] || return 0
  fi
  for name in $(layout_names "$STATE_DIR/layout.tsv"); do
    [ -f "$(shard_pid_file "$name")" ] || start_shard "$name" 0 "$first_start"
  done
  first_start=0
  [ -f "$STATE_DIR/layout.tsv" ] || log "チューナー別のmirakcの設定を待っている（$STATE_DIR/next に置いて reload を作る）"
  while [ "$stopping" = 0 ]; do
    if [ -f "$STATE_DIR/reload" ]; then
      rm -f "$STATE_DIR/reload"
      if [ -f "$STATE_DIR/next/layout.tsv" ]; then
        log "reload を受けた。チューナー別のmirakcの設定を反映する"
        apply_layout
      elif [ -f "$STATE_DIR/next/config.yml" ]; then
        demote_to_single && return 0
      else
        log "reload を受けたが、next に設定がない"
      fi
    fi
    handle_pcscd_request
    check_shards
    [ -z "$NEXT_MODE" ] || return 0
    # 直前の反映の記録は、戻す見込みがなくなったら消す
    if [ -f "$STATE_DIR/.last-reload" ]; then
      at="$(sed -n 's/^at=//p' "$STATE_DIR/.last-reload")"
      if [ $(($(date +%s) - ${at:-0})) -ge "$ROLLBACK_WINDOW" ]; then
        rm -f "$STATE_DIR/.last-reload" "$STATE_DIR/.last-changed" "$STATE_DIR/.last-removed"
      fi
    fi
    sleep "$POLL_INTERVAL"
  done
  stop_all_shards
  return 0
}
