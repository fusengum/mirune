/**
 * 同時に動かす変換の数を、priorityつきで制限するセマフォ。
 * convert-urgentはconvertより先に空きをもらい、priorityごとに「始めない」状態にできる。
 *
 * @module
 */

/** 空きを待っている呼び出し */
interface Waiter {
  priority: number;
  seq: number;
  grant: () => void;
  reject: (error: Error) => void;
}

/** そのpriorityの変換を、いまは始められない（変換する時間帯の外）。待っていたものと、新しく来たものが受け取る例外 */
export class SemaphoreBlocked extends Error {
  /**
   * @param priority - 始められないpriority
   */
  constructor(readonly priority: number) {
    super(`priority ${priority}の変換は、いまは始められない`);
    this.name = 'SemaphoreBlocked';
  }
}

/**
 * 同時に動かす変換の数の上限。convert-urgentはconvertより先に空きをもらう
 * （小さいpriorityが先）。同じpriorityは先に待った順。
 * priorityごとに「始めない」状態にでき（setBlocked）、その間は空きがあっても渡さない。
 */
export class PrioritySemaphore {
  private running = 0;
  private seq = 0;
  private readonly waiting: Waiter[] = [];
  private readonly blocked = new Set<number>();

  /**
   * @param limit - 同時に動かせる数の上限
   */
  constructor(private limit: number) {}

  /**
   * 上限を変える。増えた分は待っているものに空きを渡し、減った分は動いているものが終わってから効く。
   *
   * @param limit - 新しい上限。1未満は1にする
   */
  setLimit(limit: number): void {
    this.limit = Math.max(1, limit);
    while (this.running < this.limit) {
      const next = this.waiting.shift();
      if (next === undefined) break;
      this.running += 1;
      next.grant();
    }
  }

  /**
   * いま動いている変換の数を返す（文字起こしが、変換が動いている間は譲るのに使う）。
   *
   * @returns 動いている変換の数
   */
  get activeCount(): number {
    return this.running;
  }

  /**
   * いまの上限を返す。
   *
   * @returns 同時に動かせる数の上限
   */
  get currentLimit(): number {
    return this.limit;
  }

  /**
   * そのpriorityの変換を始めない（true）／始める（false）。始めない間は、待っているものをSemaphoreBlockedで
   * 取り下げ、新しく来たものも同じように断る。動いているものには触らない（最後まで走らせる）。
   *
   * @param priority - 対象のpriority
   * @param blocked - 始めないならtrue
   */
  setBlocked(priority: number, blocked: boolean): void {
    if (!blocked) {
      this.blocked.delete(priority);
      return;
    }
    this.blocked.add(priority);
    for (let i = this.waiting.length - 1; i >= 0; i -= 1) {
      const waiter = this.waiting[i];
      if (waiter?.priority !== priority) continue;
      this.waiting.splice(i, 1);
      waiter.reject(new SemaphoreBlocked(priority));
    }
  }

  /**
   * そのpriorityの変換を始めない状態か。
   *
   * @param priority - 調べるpriority
   * @returns 始めない状態ならtrue
   */
  isBlocked(priority: number): boolean {
    return this.blocked.has(priority);
  }

  /**
   * 空きをもらってから本体を実行し、終わったら空きを返す。
   *
   * @param priority - 空きをもらう順番。小さいほど先
   * @param body - 実行する処理
   * @returns 本体の戻り値
   * @throws {@link SemaphoreBlocked} そのpriorityが始めない状態のとき
   */
  async run<T>(priority: number, body: () => Promise<T>): Promise<T> {
    await this.acquire(priority);
    try {
      return await body();
    } finally {
      this.release();
    }
  }

  private acquire(priority: number): Promise<void> {
    if (this.blocked.has(priority)) return Promise.reject(new SemaphoreBlocked(priority));
    if (this.running < this.limit) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise((grant, reject) => {
      this.waiting.push({ priority, seq: (this.seq += 1), grant, reject });
      this.waiting.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    });
  }

  private release(): void {
    // 上限が下がっていて（視聴中）、まだ上限を超えているなら、空きは渡さない
    if (this.running > this.limit) {
      this.running -= 1;
      return;
    }
    const next = this.waiting.shift();
    if (next === undefined) this.running -= 1;
    else next.grant();
  }
}
