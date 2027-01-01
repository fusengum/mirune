/*
 * 復号器（arib-b25-stream-test）が、同じカードを使うほかの処理（全録の復号器、有料の局の確かめ、暗号のまま録られた録画の
 * 解き直し）を止めないようにする小さな包み（LD_PRELOADで読み込む）。docs/design/paid-channels-remote-card.md §3.7。
 *
 * libaribb25は、つなぐのに失敗すると SCardDisconnect(…, SCARD_RESET_CARD) でカードをリセットする。リセットされると、
 * 同じカードを使っているほかの復号器は、そのあとの送信がすべて SCARD_W_RESET_CARD になり、つなぎ直さないので
 * 暗号を残して流し続けた（全録の復号器と確かめが同じカードを使ったとき）。
 * そこで、閉じるときはリセットせず（SCARD_LEAVE_CARD）、送信がリセットで失敗したら、つなぎ直して送り直す。
 * カードとのやり取りが止まったとき（応答が欠けたとき）は、ここでカードをリセットしてつなぎ直す（下）。
 *
 * 使うカードリーダーは、pcscdに見えている最初のリーダー（docs/design/tuner-pc-decode.md §5.2、§7の3）。
 *
 * 確かめ：b25-select-test.c（イメージを作るときに動かす）。
 */
#define _GNU_SOURCE
#include <PCSC/winscard.h>
#include <dlfcn.h>
#include <stdlib.h>

typedef LONG (*disconnect_fn)(SCARDHANDLE, DWORD);
typedef LONG (*transmit_fn)(SCARDHANDLE, const SCARD_IO_REQUEST *, LPCBYTE, DWORD, SCARD_IO_REQUEST *,
                            LPBYTE, LPDWORD);
typedef LONG (*reconnect_fn)(SCARDHANDLE, DWORD, DWORD, DWORD, LPDWORD);

/* 閉じるときにカードをリセットしない（同じカードを使うほかの処理を止めないため） */
LONG SCardDisconnect(SCARDHANDLE card, DWORD disposition) {
  static disconnect_fn real = NULL;
  (void)disposition;
  if (real == NULL) real = (disconnect_fn)dlsym(RTLD_NEXT, "SCardDisconnect");
  return real == NULL ? SCARD_E_NO_SERVICE : real(card, SCARD_LEAVE_CARD);
}

/*
 * 送信が次の2つで失敗したら、つなぎ直して1度だけ送り直す：
 * - SCARD_W_RESET_CARD：ほかの処理がカードをリセットした。リセットせずにつなぎ直す
 * - SCARD_E_NOT_TRANSACTED：カードとのやり取り（T=1）が止まった。応答が欠けると（libccidの
 *   「Can't read all data」）、libccidは「T=1 state machine is DEAD. Reset the card first.」のまま、リセット
 *   するまですべての送信を断る（新しい復号器も初期化できず、全録が暗号のまま録られた）。
 *   libaribb25は閉じるときにカードをリセットしていたが、上でそれを止めたので、ここでリセットしてつなぎ直す。
 *   同じカードを使うほかの処理は、次の送信が SCARD_W_RESET_CARD になり、上のとおりつなぎ直す
 */
LONG SCardTransmit(SCARDHANDLE card, const SCARD_IO_REQUEST *send_pci, LPCBYTE send, DWORD send_len,
                   SCARD_IO_REQUEST *recv_pci, LPBYTE recv, LPDWORD recv_len) {
  static transmit_fn real = NULL;
  static reconnect_fn reconnect = NULL;
  DWORD capacity = recv_len != NULL ? *recv_len : 0;
  DWORD protocol = 0;
  LONG ret;
  if (real == NULL) real = (transmit_fn)dlsym(RTLD_NEXT, "SCardTransmit");
  if (reconnect == NULL) reconnect = (reconnect_fn)dlsym(RTLD_NEXT, "SCardReconnect");
  if (real == NULL) return SCARD_E_NO_SERVICE;
  ret = real(card, send_pci, send, send_len, recv_pci, recv, recv_len);
  if ((ret == SCARD_W_RESET_CARD || ret == SCARD_E_NOT_TRANSACTED) && reconnect != NULL &&
      reconnect(card, SCARD_SHARE_SHARED, SCARD_PROTOCOL_T1,
                ret == SCARD_E_NOT_TRANSACTED ? SCARD_RESET_CARD : SCARD_LEAVE_CARD,
                &protocol) == SCARD_S_SUCCESS) {
    if (recv_len != NULL) *recv_len = capacity;
    ret = real(card, send_pci, send, send_len, recv_pci, recv, recv_len);
  }
  return ret;
}
