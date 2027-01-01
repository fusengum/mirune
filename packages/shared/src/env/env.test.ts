import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from './index';

const base = {
  DATABASE_URL: 'postgres://mirune:pw@postgres:5432/mirune',
  REDIS_URL: 'redis://redis:6379',
  MIRAKC_A_URL: 'http://mirakc-a:40772',
};

describe('loadEnv(web)', () => {
  it('必須の値だけで読める', () => {
    const env = loadEnv('web', base);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('DATABASE_URLがなければ失敗する', () => {
    expect(() => loadEnv('web', { REDIS_URL: base.REDIS_URL })).toThrow(EnvError);
  });
});

describe('loadEnv(web) の再生まわり', () => {
  it('既定の置き場とstreamerの口を持つ', () => {
    const env = loadEnv('web', base);
    expect(env.MIRUNE_ARCHIVE_ROOT).toBe('/srv/mirune/archive');
    expect(env.MIRUNE_HLS_DIR).toBe('/var/lib/mirune/hls');
    expect(env.MIRUNE_STREAMER_URL).toBe('http://worker:9100');
  });

  it('空文字は既定に戻り、相対パスは拒む', () => {
    expect(loadEnv('web', { ...base, MIRUNE_HLS_DIR: '' }).MIRUNE_HLS_DIR).toBe(
      '/var/lib/mirune/hls',
    );
    expect(() => loadEnv('web', { ...base, MIRUNE_HLS_DIR: 'hls' })).toThrow(/MIRUNE_HLS_DIR/);
  });
});

describe('loadEnv(worker) のstreamer', () => {
  it('既定は127.0.0.1:9100、同時2、放置60秒', () => {
    const env = loadEnv('worker', { REDIS_URL: base.REDIS_URL, MIRUNE_ROLES: 'streamer' });
    expect(env.MIRUNE_STREAMER_HOST).toBe('127.0.0.1');
    expect(env.MIRUNE_STREAMER_PORT).toBe(9100);
    expect(env.MIRUNE_STREAMER_MAX_SESSIONS).toBe(2);
    expect(env.MIRUNE_STREAMER_IDLE_SECONDS).toBe(60);
    expect(env.MIRUNE_HLS_DIR).toBe('/var/lib/mirune/hls');
  });

  it('同時数とポートの範囲を検査する', () => {
    const source = { REDIS_URL: base.REDIS_URL, MIRUNE_ROLES: 'streamer' };
    expect(() => loadEnv('worker', { ...source, MIRUNE_STREAMER_MAX_SESSIONS: '0' })).toThrow(
      EnvError,
    );
    expect(() => loadEnv('worker', { ...source, MIRUNE_STREAMER_PORT: '70000' })).toThrow(EnvError);
  });
});

describe('loadEnv(worker)', () => {
  it('役割の既定は3つすべて', () => {
    expect(loadEnv('worker', base).MIRUNE_ROLES).toEqual(['coordinator', 'encoder', 'streamer']);
  });

  it('役割をカンマ区切りで読む', () => {
    const env = loadEnv('worker', { REDIS_URL: base.REDIS_URL, MIRUNE_ROLES: 'encoder, streamer' });
    expect(env.MIRUNE_ROLES).toEqual(['encoder', 'streamer']);
    expect(env.DATABASE_URL).toBeUndefined();
  });

  it('知らない役割は失敗する', () => {
    expect(() => loadEnv('worker', { ...base, MIRUNE_ROLES: 'encoder,unknown' })).toThrow(EnvError);
  });

  it('coordinatorにはDATABASE_URLが要る', () => {
    expect(() =>
      loadEnv('worker', { REDIS_URL: base.REDIS_URL, MIRUNE_ROLES: 'coordinator' }),
    ).toThrow(/DATABASE_URL/);
  });

  it('coordinatorにはMIRAKC_A_URLが要る', () => {
    expect(() =>
      loadEnv('worker', { ...base, MIRUNE_ROLES: 'coordinator', MIRAKC_A_URL: '' }),
    ).toThrow(/MIRAKC_A_URL/);
    expect(
      loadEnv('worker', { ...base, MIRUNE_ROLES: 'encoder', MIRAKC_A_URL: '' }).MIRAKC_A_URL,
    ).toBeUndefined();
  });

  it('MIRAKC_B_URLは任意。空文字は未指定で、URLでなければ拒む', () => {
    expect(loadEnv('worker', base).MIRAKC_B_URL).toBeUndefined();
    expect(loadEnv('worker', { ...base, MIRAKC_B_URL: '' }).MIRAKC_B_URL).toBeUndefined();
    expect(loadEnv('worker', { ...base, MIRAKC_B_URL: 'http://mirakc-b:40773' }).MIRAKC_B_URL).toBe(
      'http://mirakc-b:40773',
    );
    expect(() => loadEnv('worker', { ...base, MIRAKC_B_URL: 'mirakc-b' })).toThrow(EnvError);
  });

  it('MIRUNE_MIRAKC_A_DIRは任意。空文字は未指定で、相対パスは拒む', () => {
    expect(loadEnv('worker', base).MIRUNE_MIRAKC_A_DIR).toBeUndefined();
    expect(loadEnv('worker', { ...base, MIRUNE_MIRAKC_A_DIR: '' }).MIRUNE_MIRAKC_A_DIR).toBe(
      undefined,
    );
    expect(
      loadEnv('worker', { ...base, MIRUNE_MIRAKC_A_DIR: '/var/lib/mirune/mirakc-a' })
        .MIRUNE_MIRAKC_A_DIR,
    ).toBe('/var/lib/mirune/mirakc-a');
    expect(() => loadEnv('worker', { ...base, MIRUNE_MIRAKC_A_DIR: 'mirakc-a' })).toThrow(EnvError);
  });

  it('REDIS_URLの形式を検査する', () => {
    expect(() => loadEnv('worker', { ...base, REDIS_URL: 'http://redis' })).toThrow(EnvError);
  });
});

describe('loadEnv(admin)', () => {
  it('AとBの状態ディレクトリの既定', () => {
    const env = loadEnv('admin', { DATABASE_URL: base.DATABASE_URL });
    expect(env.MIRUNE_MIRAKC_A_DIR).toBe('/var/lib/mirune/mirakc-a');
    expect(env.MIRUNE_MIRAKC_B_DIR).toBe('/var/lib/mirune/mirakc-b');
  });
});

describe('loadEnvのダウンロードとバックアップ', () => {
  it('ダウンロードの同時数は既定1、1〜4の範囲', () => {
    expect(loadEnv('worker', base).MIRUNE_DOWNLOAD_MAX_CONCURRENT).toBe(1);
    expect(
      loadEnv('worker', { ...base, MIRUNE_DOWNLOAD_MAX_CONCURRENT: '2' })
        .MIRUNE_DOWNLOAD_MAX_CONCURRENT,
    ).toBe(2);
    expect(
      loadEnv('worker', { ...base, MIRUNE_DOWNLOAD_MAX_CONCURRENT: '' })
        .MIRUNE_DOWNLOAD_MAX_CONCURRENT,
    ).toBe(1);
    expect(() => loadEnv('worker', { ...base, MIRUNE_DOWNLOAD_MAX_CONCURRENT: '0' })).toThrow(
      /MIRUNE_DOWNLOAD_MAX_CONCURRENT/,
    );
  });

  it('バックアップの置き場はworkerと管理コマンドで同じ既定。相対パスは拒む', () => {
    expect(loadEnv('worker', base).MIRUNE_BACKUP_DIR).toBe('/srv/mirune/backup');
    expect(loadEnv('admin', base).MIRUNE_BACKUP_DIR).toBe('/srv/mirune/backup');
    expect(loadEnv('admin', { ...base, MIRUNE_BACKUP_DIR: '/mnt/b' }).MIRUNE_BACKUP_DIR).toBe(
      '/mnt/b',
    );
    expect(() => loadEnv('admin', { ...base, MIRUNE_BACKUP_DIR: 'backup' })).toThrow(
      /MIRUNE_BACKUP_DIR/,
    );
  });
});

describe('loadEnv(admin) の初期化まわり', () => {
  it('置き場はworkerと同じ既定。動いていないことを確かめる先は任意', () => {
    const env = loadEnv('admin', { DATABASE_URL: base.DATABASE_URL });
    expect(env.MIRUNE_RING_ROOT).toBe('/srv/mirune/ring');
    expect(env.MIRUNE_ARCHIVE_ROOT).toBe('/srv/mirune/archive');
    expect(env.MIRUNE_WORK_DIR).toBe('/var/lib/mirune/work');
    expect(env.MIRUNE_HLS_DIR).toBe('/var/lib/mirune/hls');
    expect(env.MIRUNE_LOG_DIR).toBe('/var/lib/mirune/logs');
    expect(env.MIRAKC_A_URL).toBeUndefined();
    expect(env.MIRUNE_WEB_URL).toBeUndefined();
  });

  it('空文字は既定に戻り、相対パスとURLでない値は拒む', () => {
    const source = { DATABASE_URL: base.DATABASE_URL };
    expect(loadEnv('admin', { ...source, MIRUNE_RING_ROOT: '' }).MIRUNE_RING_ROOT).toBe(
      '/srv/mirune/ring',
    );
    expect(() => loadEnv('admin', { ...source, MIRUNE_WORK_DIR: 'work' })).toThrow(
      /MIRUNE_WORK_DIR/,
    );
    expect(loadEnv('admin', { ...source, MIRUNE_WEB_URL: 'http://web:3000' }).MIRUNE_WEB_URL).toBe(
      'http://web:3000',
    );
    expect(() => loadEnv('admin', { ...source, MIRAKC_A_URL: 'mirakc-a' })).toThrow(EnvError);
  });
});
