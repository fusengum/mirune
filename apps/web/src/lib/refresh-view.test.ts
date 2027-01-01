import { describe, expect, it } from 'vitest';
import { refreshInPlaceUrl } from './refresh-view';

describe('画面の情報の取り直し', () => {
  it('再生画面は今のURL（検索語つき）をreplaceで取り直し、ほかの画面はrouter.refresh()', () => {
    expect(refreshInPlaceUrl('/watch/12', '?via=home&t=0')).toBe('/watch/12?via=home&t=0');
    expect(refreshInPlaceUrl('/watch/12', '')).toBe('/watch/12');
    expect(refreshInPlaceUrl('/programs/3', '?via=home')).toBeNull();
    expect(refreshInPlaceUrl('/', '')).toBeNull();
  });
});
