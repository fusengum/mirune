/**
 * ネットワーク越しのマシンの検出の結果の表示。
 *
 * 相手のソフトとバージョン、使用できるチューナーの数と除いたもの、使用中だったもの、復号の場所、本数や復号の注意を出す。設定のマシンのカード（HostEditor）で使用する。注意（HostNotices）は初期設定のマシンの手順でも使用する。
 *
 * @module
 */
import type { RemoteHostNotice } from '@mirune/shared/mirakc-remote';
import {
  DETECT_RESULT_TITLE,
  type DetectFact,
  type DetectResult,
  NOTICE_TONES,
  detectFacts,
} from '../../lib/detect-messages';
import shared from './Settings.module.css';

/** 検出の結果の事実（ソフト、チューナーの数など）を項目と値の並びで出す */
export function DetectionFacts({
  result,
}: {
  /** 検出の結果 */
  result: DetectResult;
}) {
  return <DetectionFactList facts={detectFacts(result)} />;
}

/** 「検出の結果」の枠（項目と値の並び。ネットワーク越しとこのマシンで共通） */
export function DetectionFactList({
  facts,
}: {
  /** 出す項目 */
  facts: readonly DetectFact[];
}) {
  return (
    <div className={shared.detection}>
      <h4 className={shared.fieldLabel}>{DETECT_RESULT_TITLE}</h4>
      <dl className={shared.facts}>
        {facts.map((fact) => (
          <div key={fact.label} className={shared.fact}>
            <dt>{fact.label}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** 注意。errorは保存を止める（呼び出し側が保存のボタンを無効にする）ので、赤で目立たせる。warningは黄、infoは添える */
export function HostNotices({
  notices,
}: {
  /** 出す注意 */
  notices: readonly RemoteHostNotice[];
}) {
  return (
    <>
      {notices.map((notice) => (
        <p
          key={notice.kind}
          className={shared.notice}
          data-tone={NOTICE_TONES[notice.level]}
          role={notice.level === 'error' ? 'alert' : 'status'}
        >
          {notice.message}
        </p>
      ))}
    </>
  );
}
