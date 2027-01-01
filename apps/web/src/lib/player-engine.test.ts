import { describe, expect, it } from 'vitest';
import { type EngineProbe, chooseEngine } from './player-engine';

const probe = (over: Partial<EngineProbe>): EngineProbe => ({
  userAgent: '',
  maxTouchPoints: 0,
  nativeHls: false,
  hlsJs: false,
  ...over,
});

const iphone =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const macSafari =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const macChrome =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const iosChrome =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.0.0 Mobile/15E148 Safari/604.1';

describe('chooseEngine', () => {
  it('iPhoneのSafariはネイティブ（hls.jsが使えても）', () => {
    expect(chooseEngine(probe({ userAgent: iphone, nativeHls: true, hlsJs: true }))).toBe('native');
  });

  it('MacのSafariはネイティブ', () => {
    expect(chooseEngine(probe({ userAgent: macSafari, nativeHls: true, hlsJs: true }))).toBe(
      'native',
    );
  });

  it('iPadがMacを名乗っていてもネイティブ', () => {
    expect(chooseEngine(probe({ userAgent: macSafari, maxTouchPoints: 5, nativeHls: true }))).toBe(
      'native',
    );
  });

  it('PCのChromeは、HLSを読めると答えてもhls.js', () => {
    expect(chooseEngine(probe({ userAgent: macChrome, nativeHls: true, hlsJs: true }))).toBe(
      'hls.js',
    );
  });

  it('iOSのChromeは中身がSafariなのでネイティブ', () => {
    expect(chooseEngine(probe({ userAgent: iosChrome, nativeHls: true, hlsJs: true }))).toBe(
      'native',
    );
  });

  it('hls.jsが使えず、ネイティブなら読める環境はネイティブ。どちらもなければ未対応', () => {
    expect(chooseEngine(probe({ userAgent: macChrome, nativeHls: true }))).toBe('native');
    expect(chooseEngine(probe({ userAgent: macChrome }))).toBe('unsupported');
  });
});
