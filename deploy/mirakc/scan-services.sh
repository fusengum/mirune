#!/bin/sh
# mirakc A・Bの局の確かめのジョブ（scan-services）のcommand。引数はmirakcの既定と同じ（--sids、--xsids）。
#
# mirakcは、このコマンドの出力が空だと確かめの失敗とみなし、そのチャンネルの前回の局を使い直す。ところが
# mirakc-aribは、何も受けられなかったとき（受け元のチューナーがほかの機器に使われているなど）にも「[]」を出し、
# mirakcはそれを「局なし」として前回の局を消す。全録の局が消えると、受けられるようになっても次の確かめ
# （既定は08:01・20:01）まで録らない。
# そこで、局が1つもない結果は出さずに、前回の局を使い直させる。
# shortcut: 本当に局がなくなったチャンネルでも前回の局が残る。局の見直しはチャンネルの取り込み（別の道）で行う
out=$(timeout 30 "${MIRUNE_MIRAKC_ARIB:-mirakc-arib}" scan-services "$@") || exit "$?"
case "$(printf '%s' "$out" | tr -d ' \t\r\n')" in
  '' | '[]') exit 0 ;;
esac
printf '%s\n' "$out"
