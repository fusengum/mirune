import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isInsideRoot } from './index';

describe('isInsideRoot', () => {
  it('root自身はallowRootに従う', () => {
    expect(isInsideRoot('/a/b', '/a/b', { allowRoot: true })).toBe(true);
    expect(isInsideRoot('/a/b', '/a/b', { allowRoot: false })).toBe(false);
  });

  it('下のパスは入る', () => {
    expect(isInsideRoot('/a/b', '/a/b/c', { allowRoot: false })).toBe(true);
    expect(isInsideRoot('/a/b', '/a/b/c/d.ts', { allowRoot: true })).toBe(true);
  });

  it('名前の前方が同じ隣のディレクトリは入らない', () => {
    expect(isInsideRoot('/a/b', '/a/bc', { allowRoot: true })).toBe(false);
    expect(isInsideRoot('/a/b', '/a/bc/d', { allowRoot: false })).toBe(false);
  });

  it('`..`で外へ出るものは入らない', () => {
    expect(isInsideRoot('/a/b', '/a/b/..', { allowRoot: true })).toBe(false);
    expect(isInsideRoot('/a/b', '/a/b/../c', { allowRoot: false })).toBe(false);
    expect(isInsideRoot('/a/b', '/a/b/c/../../b/d', { allowRoot: false })).toBe(true);
    expect(isInsideRoot('/a/b', '/a', { allowRoot: true })).toBe(false);
    expect(isInsideRoot('/a/b', '/', { allowRoot: true })).toBe(false);
  });

  it('末尾の`/`は無視する', () => {
    expect(isInsideRoot('/a/b/', '/a/b', { allowRoot: true })).toBe(true);
    expect(isInsideRoot('/a/b/', '/a/b', { allowRoot: false })).toBe(false);
    expect(isInsideRoot('/a/b', '/a/b/c/', { allowRoot: false })).toBe(true);
  });

  it('相対パスは作業ディレクトリから解く', () => {
    expect(isInsideRoot(process.cwd(), 'x/y', { allowRoot: false })).toBe(true);
    expect(isInsideRoot('x', 'x/y', { allowRoot: false })).toBe(true);
    expect(isInsideRoot(resolve('x'), 'x', { allowRoot: false })).toBe(false);
  });
});
