import { describe, expect, it } from 'vitest';
import { GET } from './route';

const open = (mode: string) =>
  GET(new Request('http://localhost/'), { params: Promise.resolve({ mode }) });

describe('/display/[mode]', () => {
  it('選んだ表示をcookieに書いて、ホームへ戻る', async () => {
    const response = await open('immersive');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('set-cookie')).toContain('mirune_display=immersive;');
  });

  it('largeは、通常の表示にする', async () => {
    const response = await open('large');
    expect(response.status).toBe(302);
    expect(response.headers.get('set-cookie')).toContain('mirune_display=normal;');
  });

  it('知らない表示は404', async () => {
    expect((await open('tv')).status).toBe(404);
  });
});
