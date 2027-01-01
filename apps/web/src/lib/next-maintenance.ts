/**
 * 次のメンテナンスの時刻を求める関数（{@link nextJstTime}の別名）。
 *
 * 画面の確認の文に使う。保存する時刻はサーバーが決める。
 *
 * @module
 */
import { nextJstTime } from '@mirune/shared/domain';

/** 日本時間の`HH:MM`といまの時刻から、次にその時刻になる日時を求める */
export const nextMaintenance = nextJstTime;
