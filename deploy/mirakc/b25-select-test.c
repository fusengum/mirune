/*
 * b25-select.so（復号器の包み）の確かめ。イメージを作るとき（Dockerfileのb25selectの段）に動かす。
 * 同じファイルを2通りに作る：
 *   -DFAKE_PCSC -shared  作り物のpcscのライブラリ（送信の失敗と、つなぎ直しの記録）
 *   そのまま             確かめのプログラム。作り物のライブラリとつなぎ、b25-select.so を LD_PRELOAD で読ませて動かす
 */
#include <PCSC/winscard.h>
#include <stdio.h>
#include <string.h>

#ifdef FAKE_PCSC

/* 作り物の状態。dead=1 ならリセットまで SCARD_E_NOT_TRANSACTED、reset_once=1 なら1度だけ SCARD_W_RESET_CARD */
int fake_dead = 0;
int fake_reset_once = 0;
DWORD fake_last_reconnect = 99;
DWORD fake_last_disconnect = 99;
int fake_reconnects = 0;

LONG SCardTransmit(SCARDHANDLE card, const SCARD_IO_REQUEST *send_pci, LPCBYTE send, DWORD send_len,
                   SCARD_IO_REQUEST *recv_pci, LPBYTE recv, LPDWORD recv_len) {
  (void)card, (void)send_pci, (void)send, (void)send_len, (void)recv_pci;
  if (fake_dead) return SCARD_E_NOT_TRANSACTED;
  if (fake_reset_once) {
    fake_reset_once = 0;
    return SCARD_W_RESET_CARD;
  }
  recv[0] = 0x90;
  recv[1] = 0x00;
  *recv_len = 2;
  return SCARD_S_SUCCESS;
}

LONG SCardReconnect(SCARDHANDLE card, DWORD share, DWORD protocols, DWORD init, LPDWORD active) {
  (void)card, (void)share, (void)protocols;
  fake_reconnects++;
  fake_last_reconnect = init;
  if (init == SCARD_RESET_CARD) fake_dead = 0;
  *active = SCARD_PROTOCOL_T1;
  return SCARD_S_SUCCESS;
}

LONG SCardDisconnect(SCARDHANDLE card, DWORD disposition) {
  (void)card;
  fake_last_disconnect = disposition;
  return SCARD_S_SUCCESS;
}

#else

extern int fake_dead, fake_reset_once, fake_reconnects;
extern DWORD fake_last_reconnect, fake_last_disconnect;

static int failures = 0;
#define CHECK(cond, what)                       \
  do {                                          \
    if (!(cond)) {                              \
      fprintf(stderr, "NG: %s\n", what);        \
      failures++;                               \
    }                                           \
  } while (0)

static LONG transmit(void) {
  BYTE cmd[5] = {0x90, 0x30, 0x00, 0x00, 0x00};
  BYTE recv[258];
  DWORD len = sizeof recv;
  SCARD_IO_REQUEST pci = {SCARD_PROTOCOL_T1, sizeof(SCARD_IO_REQUEST)};
  return SCardTransmit(1, &pci, cmd, sizeof cmd, NULL, recv, &len);
}

int main(void) {
  CHECK(transmit() == SCARD_S_SUCCESS && fake_reconnects == 0, "ふつうの送信はそのまま通す");

  fake_dead = 1;
  CHECK(transmit() == SCARD_S_SUCCESS, "やり取りが止まったら、リセットして送り直す");
  CHECK(fake_reconnects == 1 && fake_last_reconnect == SCARD_RESET_CARD, "そのときはカードをリセットする");

  fake_reset_once = 1;
  CHECK(transmit() == SCARD_S_SUCCESS, "ほかの処理がリセットしていたら、つなぎ直して送り直す");
  CHECK(fake_reconnects == 2 && fake_last_reconnect == SCARD_LEAVE_CARD, "そのときはリセットしない");

  SCardDisconnect(1, SCARD_RESET_CARD);
  CHECK(fake_last_disconnect == SCARD_LEAVE_CARD, "閉じるときはリセットしない");

  if (failures == 0) puts("b25-select: ok");
  return failures == 0 ? 0 : 1;
}

#endif
