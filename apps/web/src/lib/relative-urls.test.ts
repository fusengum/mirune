import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import manifest from '../app/manifest';

/*
 * LANのhttpでも、tailscale serve（別のホスト名、https）でも同じに動くよう、Miruneは絶対URLを
 * 作らない（docs/design/plain-server.md §8.3）。URLはすべてオリジンからの相対（`/`で始まり`//`で始まらない）。
 * 要求のHostやX-Forwarded-*からURLを組み立てるコードが入ったら、この試験で気づく。
 */

const isRootRelative = (url: string) => url.startsWith('/') && !url.startsWith('//');

describe('PWAのマニフェスト', () => {
  it('id、start_url、scope、アイコン、よく使う画面のURLは、どれもオリジンからの相対', () => {
    const m = manifest();
    const urls = [
      m.id ?? '',
      m.start_url ?? '',
      m.scope ?? '',
      ...(m.icons ?? []).map((icon) => icon.src),
      ...(m.shortcuts ?? []).map((s) => s.url),
    ];
    expect(urls.length).toBeGreaterThan(4);
    for (const url of urls) expect(isRootRelative(url), url).toBe(true);
  });
});

const srcRoot = fileURLToPath(new URL('..', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('画面とAPIのコード', () => {
  it('要求のHost・X-Forwarded-*・request.urlから、利用者に返すURLを組み立てない', () => {
    // 外のURLを作る道具になりうる書き方。webの内側の行き先（streamer）を作るnew URL(path, baseUrl)は対象外
    const patterns = [
      /x-forwarded-(host|proto)/i,
      /\.get\(\s*['"]host['"]\s*\)/,
      /new URL\(\s*request\.url/,
      /request\.nextUrl\.origin/,
      /headers\(\)\)?\.get\(\s*['"]origin['"]/,
    ];
    const offenders: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      const text = readFileSync(file, 'utf8');
      for (const pattern of patterns) {
        if (pattern.test(text)) offenders.push(`${relative(srcRoot, file)}: ${pattern.source}`);
      }
    }
    // Service Workerは、ブラウザの中で自分のオリジンと比べるだけ（サーバーではURLを作らない）。
    // 守り（request-guard.ts、proxy.ts）はHostとOriginを比べるだけ、auth.tsはCookieにSecureを付けるかを決めるだけ
    const allowed = ['lib/service-worker.ts', 'lib/request-guard.ts', 'lib/auth.ts', 'proxy.ts'];
    expect(offenders.filter((o) => !allowed.some((file) => o.startsWith(`${file}:`)))).toEqual([]);
  });

  it('再生のプレイリスト、表示の切り替えの戻り先は相対のURL', () => {
    const sessions = readFileSync(join(srcRoot, 'app/api/playback/sessions/route.ts'), 'utf8');
    expect(sessions).toMatch(/playlistUrl: `\/api\/playback\/hls\//);
    const display = readFileSync(join(srcRoot, 'app/display/[mode]/route.ts'), 'utf8');
    expect(display).toMatch(/location: '\/'/);
  });
});
