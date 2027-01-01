/**
 * マシン（チューナーのあるマシン、変換ワーカー）の画面での呼び方。
 *
 * DBのtuner_hosts.name（localなど）とworkers.name（MIRUNE_WORKER_NAME、またはコンテナID）は内部の名前で、
 * 画面に出さない。利用者が付けた名前（display_name）があればそれ、なければ種類から決める。副作用のない関数のみ。
 *
 * @module
 */

/** 呼び方を決めるマシンの情報 */
export interface LabelledHost {
  /** 利用者が付けた名前。なければnull */
  displayName: string | null;
  /** マシンの種類 */
  kind: 'local' | 'mirakc' | 'mirakurun';
  /** 接続先のURL。録画サーバー自身ならnull */
  baseUrl: string | null;
}

/** 録画サーバー自身の呼び方 */
export const LOCAL_MACHINE_LABEL = 'このマシン（録画サーバー）';

/**
 * 接続先のURLからホスト名だけを出す。ポートは付けない。
 *
 * @param url 接続先のURL
 * @returns ホスト名。読めなければnull
 */
function hostnameOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * マシンの画面での呼び方を決める。
 *
 * @param host マシンの情報
 * @returns 利用者が付けた名前、なければ種類から決めた呼び方
 */
export function hostLabel(host: LabelledHost): string {
  const given = host.displayName?.trim() ?? '';
  if (given !== '') return given;
  if (host.kind === 'local') return LOCAL_MACHINE_LABEL;
  return hostnameOf(host.baseUrl) ?? 'ネットワーク越しのマシン';
}

/** 呼び方を決める変換ワーカーの情報 */
export interface LabelledWorker {
  /** 利用者が付けた名前。なければnull */
  displayName: string | null;
  /** ワーカーのロール */
  roles: readonly string[];
}

/**
 * 変換ワーカーの呼び方。coordinatorを持つワーカーは録画サーバー自身。それ以外（配置パターン5の追加の変換マシン）は
 * 「変換マシン1」のように番号で呼ぶ。
 *
 * @param worker ワーカーの情報
 * @param index 同じ種類の中の番号（0から）
 * @returns 画面での呼び方
 */
export function workerLabel(worker: LabelledWorker, index = 0): string {
  const given = worker.displayName?.trim() ?? '';
  if (given !== '') return given;
  if (worker.roles.includes('coordinator')) return LOCAL_MACHINE_LABEL;
  return `変換マシン${index + 1}`;
}

/**
 * 利用者が付ける名前を整える。前後の空白を除き、40文字までにする。
 *
 * @param value 入力された名前
 * @returns 整えた名前。空ならnull（既定の呼び方に戻す）
 */
export function normalizeDisplayName(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed.slice(0, 40);
}

/** 呼び方を決めるチューナーの情報 */
export interface LabelledTuner {
  /** チューナーのid */
  id: number;
  /** チューナーを持つマシンのid */
  hostId: number;
  /** 並び順。小さいほど先 */
  sortOrder: number;
}

/**
 * チューナーの画面での呼び方（「チューナー1」）。チューナーの内部の名前（`t1`）は、設定ファイルと
 * 編集の欄にのみ使い、表示には出さない。番号はマシンごとに、並び順（sort_order、id）で1から振る。
 * `short`はマシンの中での呼び方（「チューナー1」）、`full`は、チューナーを持つマシンが2台以上あるときにマシンの
 * 呼び方を添えたもの（「このマシンのチューナー1」）。1台のみなら`full`も「チューナー1」。
 *
 * @param tuners チューナー
 * @param hosts チューナーを持つマシン
 * @returns チューナーのidごとの呼び方
 */
export function tunerLabels(
  tuners: readonly LabelledTuner[],
  hosts: readonly (LabelledHost & { id: number })[],
): Map<number, { short: string; full: string }> {
  const hostById = new Map(hosts.map((host) => [host.id, host]));
  const byHost = new Map<number, LabelledTuner[]>();
  for (const tuner of tuners) {
    const list = byHost.get(tuner.hostId);
    if (list === undefined) byHost.set(tuner.hostId, [tuner]);
    else list.push(tuner);
  }
  // 名前を付けていないこのマシンは、短く「このマシン」と呼ぶ（「このマシン（録画サーバー）のチューナー1」にしない）
  const machineOf = (host: LabelledHost): string =>
    host.kind === 'local' && (host.displayName?.trim() ?? '') === ''
      ? 'このマシン'
      : hostLabel(host);
  const labels = new Map<number, { short: string; full: string }>();
  for (const [hostId, list] of byHost) {
    const host = hostById.get(hostId);
    const sorted = [...list].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
    sorted.forEach((tuner, index) => {
      const short = `チューナー${index + 1}`;
      labels.set(tuner.id, {
        short,
        full: byHost.size > 1 && host !== undefined ? `${machineOf(host)}の${short}` : short,
      });
    });
  }
  return labels;
}
