import { describe, expect, it } from 'vitest';
import * as messages from './rules-messages';

/** 内部用語（ui-wording.md §3）と、変換の設定まわりの内部の呼び名 */
const INTERNAL =
  /\bring\b|\bTS\b|HEVC|mirakc|EPG|セッション|パケット|ストリーム|トランスコード|キュー|ジョブ|JSON|プロファイル|\bqvbr\b|\bbwdif\b|\bbob\b|\bvfr\b|\bcfr\b|\bfps\b|NVENC|品質ルール|quality/i;

describe('番組ごとのルールの文言', () => {
  const sentences = [
    messages.RULES_LEAD,
    messages.RULES_EMPTY_TEXT,
    messages.RULE_KEYWORD_NOTE,
    messages.RULE_AUTO_KEEP_NOTE,
    messages.RULE_SKIP_NOTE,
    messages.RULE_RETENTION_NOTE,
    messages.RULE_DUPLICATE_TEXT,
    messages.RULE_UNSAVED_MATCH,
    messages.RULES_SAVED_TEXT,
    messages.RULE_NO_VALUE_TEXT,
    messages.RULE_RETENTION_INVALID_TEXT,
    messages.RULE_KEYWORD_REQUIRED_TEXT,
    messages.CHANNEL_DEFAULTS_NOTE,
    messages.PROFILES_LEAD,
    messages.PROFILES_DETAILS_NOTE,
    messages.PROFILES_ORDER_NOTE,
    messages.PROFILE_GENRES_NOTE,
    messages.PROFILE_FPS_NOTE,
    messages.PROFILE_QUALITY_NOTE,
    messages.PROFILE_SCALE_NOTE,
    messages.PROFILE_SAVED_TEXT,
    messages.PROFILE_RESET_DONE_TEXT,
    messages.PROFILE_DELETED_TEXT,
    messages.PROFILE_NO_CATCH_ALL_TEXT,
    messages.PROFILE_NAME_TAKEN_TEXT,
    messages.PROFILE_BUILTIN_NAME_TEXT,
    messages.PROFILE_BUILTIN_DELETE_TEXT,
    messages.PROFILE_NAME_REQUIRED_TEXT,
    messages.PROFILE_QVBR_INVALID_TEXT,
    messages.profileResetConfirm('アニメ'),
    messages.profileDeleteConfirm('音楽'),
    messages.profileInUseText({ rules: 2, channels: 0 }),
    messages.profileInUseText({ rules: 0, channels: 1 }),
    messages.profileInUseText({ rules: 2, channels: 1 }),
    messages.genreOverlapText(7, ['アニメ', '音楽']),
  ];

  it('ですます調で「。」または「？」で閉じ、内部用語を表示しない', () => {
    for (const text of sentences) {
      expect(text, text).toMatch(/[。？]$/);
      expect(text, text).not.toMatch(INTERNAL);
    }
  });

  it('ルールが0件のときの案内は、おまかせで変換していることを一言で言う', () => {
    expect(messages.RULES_EMPTY_TEXT).toBe(
      '今はすべての番組を、ジャンルに合わせた標準の設定で変換しています。',
    );
    expect(messages.RULE_ADD).toBe('ルールを追加');
  });

  it('見出しとボタンは名詞か短い語句で、「。」を付けない', () => {
    const labels = [
      messages.RULES_TITLE,
      messages.PROFILES_TITLE,
      messages.PROFILES_DETAILS_SUMMARY,
      messages.CHANNEL_DEFAULTS_SUMMARY,
      messages.RULE_ADD,
      messages.RULE_DELETE,
      messages.RULE_MOVE_UP,
      messages.RULE_MOVE_DOWN,
      messages.RULES_SAVE,
      messages.PROFILE_ADD,
      messages.PROFILE_RESET,
      messages.PROFILE_DELETE,
      messages.PROFILE_CHANGED_TAG,
      messages.PROFILE_BUILTIN_TAG,
      messages.PROFILE_EXTRA_TAG,
    ];
    for (const label of labels) {
      expect(label, label).not.toMatch(/[。？]$/);
      expect(label, label).not.toMatch(INTERNAL);
    }
    expect(messages.PROFILES_DETAILS_SUMMARY).toBe('細かく設定する');
    expect(messages.PROFILE_CHANGED_TAG).toBe('変更済み');
    expect(messages.PROFILE_RESET).toBe('既定に戻す');
  });

  it('該当する番組の数は「12本」「該当する番組はありません」', () => {
    expect(messages.matchCountText(12)).toBe('12本');
    expect(messages.matchCountText(0)).toBe('該当する番組はありません');
  });

  it('使用されていて削除できない理由は、ルールの件数と局の数を言う', () => {
    expect(messages.profileInUseText({ rules: 2, channels: 1 })).toBe(
      'この設定はルール2件と局1局で使用されているため、削除できません。',
    );
    expect(messages.profileInUseText({ rules: 0, channels: 3 })).toBe(
      'この設定は局3局で使用されているため、削除できません。',
    );
    expect(messages.profileUsageText({ rules: 0, channels: 0 })).toBeNull();
  });

  it('準備中のコマ数には「準備中」と添える', () => {
    expect(messages.FPS_LABELS.film24).toContain('準備中');
    expect(messages.FPS_LABELS.vfr).toContain('準備中');
    expect(messages.FPS_LABELS.cfr60).not.toContain('準備中');
  });

  it('検索へのリンクは、キーワードなら検索語、ジャンルなら大分類にする', () => {
    expect(messages.ruleSearchHref({ matchKind: 'keyword', pattern: ' ガイア ' })).toBe(
      '/search?q=%E3%82%AC%E3%82%A4%E3%82%A2',
    );
    expect(messages.ruleSearchHref({ matchKind: 'genre', pattern: '7' })).toBe('/search?genre=7');
    expect(messages.ruleSearchHref({ matchKind: 'keyword', pattern: '  ' })).toBeNull();
  });

  it('解像度の選択肢は「元のまま」か幅×高さ', () => {
    expect(messages.scaleLabel(undefined)).toBe('元のまま');
    expect(messages.scaleLabel({ width: 1280, height: 720 })).toBe('1280×720');
    expect(messages.scaleValue({ width: 1280, height: 720 })).toBe('1280x720');
    expect(messages.scaleValue(undefined)).toBe('');
  });

  it('画質の値と対象のジャンルを一覧の文にする', () => {
    expect(
      messages.qualityValuesText({
        high: { qvbr: 32 },
        standard: { qvbr: 36 },
        long: { qvbr: 40 },
      }),
    ).toBe('32／36／40');
    expect(messages.profileGenresText([])).toBe('ほかに該当しない番組すべて');
    expect(messages.profileGenresText([7])).toBe('アニメ・特撮');
  });
});
