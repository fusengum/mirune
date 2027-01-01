/**
 * CMのない局（NHK・放送大学・有料の映画局・通販の局）の判定。副作用なし。
 *
 * CMスキップの局の一覧で、閉じた枠「CMのない局」にまとめるのに使う（ロゴを作れなくはしない）。
 * BSはサービスIDが全国で同じなので、IDで決める。地デジとCSは地域や事業者でIDが変わるので、局名で決める。
 *
 * @see docs/design/cm-detection.md §4.10
 * @module
 */

/** BSのCMのない局のサービスID：NHK BS（101・102）、WOWOW（191〜193）、スター・チャンネル（200〜202）、放送大学（231〜233）、通販（055、161 QVC） */
const NO_CM_BS_SERVICE_IDS = new Set([
  55, 101, 102, 161, 191, 192, 193, 200, 201, 202, 231, 232, 233,
]);

/** 局名で決めるCMのない局 */
const NO_CM_NAME =
  /NHK|ＮＨＫ|放送大学|ショップ|ショッピング|通販|QVC|ＱＶＣ|WOWOW|ＷＯＷＯＷ|スター・?チャンネル/i;

/**
 * CMのない局か。
 *
 * @param channel 局の種類、サービスID、名前
 * @returns CMのない局ならtrue
 */
export function isNoCmChannel(channel: { type: string; serviceId: number; name: string }): boolean {
  if (channel.type === 'BS' && NO_CM_BS_SERVICE_IDS.has(channel.serviceId)) return true;
  return NO_CM_NAME.test(channel.name);
}
