import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkerVersion } from '../../lib/worker-versions';
import { MachineVersionsCard } from './MachineVersionsCard';

const worker = (id: number, version: string | null, roles = ['coordinator']): WorkerVersion => ({
  id,
  displayName: id === 1 ? null : `マシン${String(id)}`,
  roles,
  version,
});

const render = (workers: WorkerVersion[]) =>
  renderToStaticMarkup(createElement(MachineVersionsCard, { workers, serverVersion: '0.12.0' }));

describe('MachineVersionsCard', () => {
  it('録画サーバーと同じバージョンには、ラベルを付けない', () => {
    const html = render([worker(1, '0.12.0')]);
    expect(html).toContain('v0.12.0');
    expect(html).not.toContain('バージョンが異なります');
  });

  it('違うバージョンにはラベルを付け、分からないものは「不明」', () => {
    expect(render([worker(2, '0.11.0', ['encoder'])])).toContain('バージョンが異なります');
    const unknown = render([worker(3, null)]);
    expect(unknown).toContain('不明');
    expect(unknown).not.toContain('バージョンが異なります');
  });

  it('マシンがなければ何も出さない', () => {
    expect(render([])).toBe('');
  });
});
