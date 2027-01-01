/**
 * 放送の番組情報の表示。番組の詳細のカードと再生画面で使用する。
 *
 * @module
 */
import {
  type ProgramInfoInput,
  describeProgramInfo,
  isProgramInfoEmpty,
} from '@mirune/shared/domain';
import { GenreMark } from './GenreMark';
import styles from './ProgramInfo.module.css';

/**
 * 放送の番組情報（ジャンル、シリーズ、映像、音声、字幕、詳しい内容）。
 * 番組の詳細のカードと再生画面で同じものを出す。項目のない番組は、その行を出さない。
 * 詳しい内容（出演者、あらすじなど）は見出しごとに区切る。
 */
export function ProgramInfo({
  info,
  hideGenres = false,
  part = 'all',
}: {
  /** 放送の番組情報 */
  info: ProgramInfoInput;
  /** ジャンルを別の場所に出しているとき、ここでは出さない（イマーシブの詳細） */
  hideGenres?: boolean;
  /**
   * 出す部分。`facts`はジャンルと短い項目（映像・音声・字幕など）、`sections`は詳しい内容（番組内容・出演者など）。
   * イマーシブの詳細は、短い項目を右の細い列に、詳しい内容を説明の下の広い列に分けて置く
   */
  part?: 'all' | 'facts' | 'sections';
}) {
  const described = describeProgramInfo(info);
  const view = hideGenres ? { ...described, genres: [] } : described;
  const facts: { label: string; value: React.ReactNode }[] = [];

  if (view.series !== null) {
    const parts = [view.series.name, view.series.episodeText].filter(
      (p): p is string => p !== null,
    );
    facts.push({ label: 'シリーズ', value: parts.join('　') });
  }
  if (view.video !== null) facts.push({ label: '映像', value: view.video.text });
  if (view.audios.length > 0) {
    facts.push({
      label: '音声',
      value: (
        <ul className={styles.audios}>
          {view.audios.map((audio, index) => (
            <li key={index}>
              {view.audios.length > 1 ? (
                <span className={styles.audioRole}>{audio.main ? '主音声' : '副音声'}</span>
              ) : null}
              {audio.text}
            </li>
          ))}
        </ul>
      ),
    });
  }
  if (view.bilingual) facts.push({ label: '二か国語', value: 'あり' });
  if (view.audioDescription) facts.push({ label: '解説放送', value: 'あり' });
  if (view.caption !== null) facts.push({ label: '字幕', value: view.caption ? 'あり' : 'なし' });

  if (isProgramInfoEmpty(view)) return null;
  const showFacts = part !== 'sections' && (view.genres.length > 0 || facts.length > 0);
  const showSections = part !== 'facts' && view.sections.length > 0;
  if (!showFacts && !showSections) return null;

  return (
    <div className={styles.info}>
      {!showFacts || view.genres.length === 0 ? null : (
        <div className={styles.genres}>
          <GenreMark genres={info.genres} mode="all" />
        </div>
      )}
      {!showFacts || facts.length === 0 ? null : (
        <dl className={styles.facts}>
          {facts.map((fact) => (
            <div key={fact.label} className={styles.fact}>
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {!showSections ? null : (
        <div className={styles.sections}>
          {view.sections.map((section, index) => (
            <section key={index} className={styles.section}>
              {section.heading === '' ? null : (
                <h3 className={styles.heading}>{section.heading}</h3>
              )}
              <p className={styles.body}>{section.body}</p>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
