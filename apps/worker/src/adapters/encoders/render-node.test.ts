import { describe, expect, it } from 'vitest';
import { findRenderNode } from './render-node';

const deps = (files: string[]) => ({
  exists: (path: string) => files.includes(path.replace('/dev/dri/', '')),
  list: () => files,
});

describe('findRenderNode', () => {
  it('インストーラーが書いたノードがあればそれを使う', () => {
    expect(findRenderNode('/dev/dri/renderD129', deps(['renderD128', 'renderD129']))).toBe(
      '/dev/dri/renderD129',
    );
  });

  it('書いたノードが見えなければ、renderD*の最初', () => {
    expect(findRenderNode('/dev/dri/renderD130', deps(['renderD129', 'renderD128']))).toBe(
      '/dev/dri/renderD128',
    );
    expect(findRenderNode(undefined, deps(['card0', 'renderD128']))).toBe('/dev/dri/renderD128');
  });

  it('renderノードがなければnull', () => {
    expect(findRenderNode(undefined, deps(['card0']))).toBeNull();
    expect(findRenderNode('', deps([]))).toBeNull();
  });
});
