/**
 * 変換の同時数と、変換を始めてよい時間帯を決める。convertとconvert-urgentの2つのキューのworkerと、
 * 同時数のセマフォを操作する。設定、視聴のためのトランスコードの本数、更新のシグナル、エンコーダーが使えるかを受け取り、
 * そのつど決め直す。Redisには触れない（値は呼び出す側が渡す）。
 *
 * @see docs/design/encoders.md §5.2
 * @module
 */
import type { Logger } from 'pino';
import {
  type WorkerSettings,
  effectiveConcurrency,
  isWithinWindow,
  jstHourOf,
} from '@mirune/shared/domain';
import type { PrioritySemaphore } from './semaphore';

/** BullMQのWorkerのうち、ここで操作する部分（テストで差し替える） */
export interface ThrottledWorker {
  /** 同時に処理するジョブの数 */
  concurrency: number;
}

/** 止めたり再開したりできるBullMQのWorker */
export interface PausableWorker extends ThrottledWorker {
  /** 取りにいくのをやめる（動いているジョブは待たない） */
  pause: () => Promise<void>;
  /** 取りにいくのを再開する */
  resume: () => Promise<void>;
  /** autorun: falseで作ったものを動かし始める */
  start: () => void;
}

/** semaphoreでconvert-urgentに割り当てているpriority（小さいほど先） */
export const URGENT_PRIORITY = 0;
/** semaphoreでconvertに割り当てているpriority */
export const NORMAL_PRIORITY = 1;

/** {@link ConvertThrottle}の設定 */
export interface ConvertThrottleOptions {
  /** 同時数を制限するセマフォ */
  semaphore: PrioritySemaphore;
  /** convert-urgent。時間帯では止めない（上書きが近い番組と、残した番組）。更新のシグナル（drain）では止める */
  urgent: PausableWorker;
  /** convert。時間帯の外では止める */
  normal: PausableWorker;
  /** ログの出力先 */
  log: Logger;
}

/**
 * 変換の同時数と、変換を始めてよい時間帯を決める：
 * - 同時数：設定の数から、視聴のためのトランスコードの本数を引く（最少1）。動いている変換は止めない
 * - 時間帯：日本時間の時間帯の外ではconvertを取らず、semaphoreで待っているものも取り下げる。
 *   convert-urgentは時間帯に関わらず動かす
 * - 更新のシグナル（drain。Redisの`mirune:convert:drain`）：置かれている間はconvertもconvert-urgentも取らず、
 *   semaphoreで待っているものも取り下げる。動いている変換は止めない（最後まで走らせる）。外れたら取り始める
 * - 使えるエンコーダーがないとき（自動で、ハードウェアが見つからない）も、更新のシグナルと同じにどちらも取らない
 *
 * 設定と視聴の数は別々の間隔で届くので、最後に届いた値を覚えて、そのつど決め直す。
 */
export class ConvertThrottle {
  private settings: WorkerSettings | null = null;
  private active = 0;
  /** 時間帯の判定を一度でも済ませたか（最初の1回は、中でも外でも動かし方を決める） */
  private decided = false;
  private allowed = true;
  /** 更新のシグナルが置かれているか。起動時に読んだ値から始める（置かれていたら、最初から取らない） */
  private draining = false;
  /** 設定したエンコーダーが、このマシンで使えないか。使えないあいだは取らない */
  private unavailable = false;
  /** convertのWorkerを動かし始めたか（時間帯の外・シグナルのもとで起動したときは、許されるまで動かさない） */
  private started = false;
  private paused = false;
  private normalOpen = true;
  private urgentOpen = true;
  /** convert-urgentのWorkerを動かし始めたか（シグナルのもとで起動したときは、外れるまで動かさない） */
  private urgentStarted = false;
  private urgentPaused = false;

  /**
   * @param options - セマフォと2つのworker
   */
  constructor(private readonly options: ConvertThrottleOptions) {}

  /**
   * いまの同時数の上限を返す。
   *
   * @returns 同時数の上限
   */
  get concurrency(): number {
    return this.options.semaphore.currentLimit;
  }

  /**
   * いま変換を行う時間帯の中かを返す。
   *
   * @returns 時間帯の中ならtrue
   */
  get windowOpen(): boolean {
    return this.allowed;
  }

  /**
   * いま動いている視聴のトランスコードの本数を返す。
   *
   * @returns 本数
   */
  get transcodes(): number {
    return this.active;
  }

  /**
   * 更新のシグナルが置かれているかを返す。
   *
   * @returns 置かれているならtrue
   */
  get isDraining(): boolean {
    return this.draining;
  }

  /**
   * 更新のシグナルが置かれているかを覚える。読めなかったときは呼ばない（前の状態のまま）。
   *
   * @param draining - 置かれているならtrue
   */
  setDraining(draining: boolean): void {
    this.draining = draining;
  }

  /**
   * 設定したエンコーダーが、このマシンで使えないかを返す。
   *
   * @returns 使えないならtrue
   */
  get isUnavailable(): boolean {
    return this.unavailable;
  }

  /**
   * 設定したエンコーダーが、このマシンで使えないかを覚える。設定が変わるたびに呼ぶ。
   *
   * @param unavailable - 使えないならtrue
   */
  setUnavailable(unavailable: boolean): void {
    this.unavailable = unavailable;
  }

  /**
   * 設定画面の値を覚える。
   *
   * @param settings - 設定の値。null（読めない）なら、前の値のまま
   */
  setSettings(settings: WorkerSettings | null): void {
    if (settings !== null) this.settings = settings;
  }

  /**
   * いま動いている視聴のトランスコードの本数を覚える。
   *
   * @param count - 本数。負の値は0にする
   */
  setActive(count: number): void {
    this.active = Math.max(0, count);
  }

  /**
   * 覚えている値から、同時数と時間帯を決め直す。起動時と、設定・視聴の数・時刻が変わるたびに呼ぶ。
   *
   * @param now - 時間帯の判定に使う現在時刻
   */
  async apply(now: Date): Promise<void> {
    const { semaphore, urgent, normal, log } = this.options;
    const settings = this.settings;
    if (settings === null) return;

    const target = effectiveConcurrency(settings.concurrency, this.active);
    if (target !== semaphore.currentLimit) {
      const before = semaphore.currentLimit;
      semaphore.setLimit(target);
      urgent.concurrency = target;
      normal.concurrency = target;
      log.info(
        { concurrency: target, before, configured: settings.concurrency, viewing: this.active },
        this.active > 0 && target < settings.concurrency
          ? '視聴のための変換が動いているので、同時に動かす変換の数を減らした'
          : '同時に動かす変換の数を変えた',
      );
    }

    const within = isWithinWindow(jstHourOf(now), settings.windowStart, settings.windowEnd);
    const blocked = this.draining || this.unavailable;
    const normalOpen = within && !blocked;
    const urgentOpen = !blocked;
    const first = !this.decided;
    const windowChanged = this.decided && within !== this.allowed;
    const normalChanged = first || normalOpen !== this.normalOpen;
    const urgentChanged = first || urgentOpen !== this.urgentOpen;
    this.decided = true;
    this.allowed = within;
    this.normalOpen = normalOpen;
    this.urgentOpen = urgentOpen;
    if (!normalChanged && !urgentChanged) return;
    semaphore.setBlocked(NORMAL_PRIORITY, !normalOpen);
    semaphore.setBlocked(URGENT_PRIORITY, !urgentOpen);

    if (urgentChanged) {
      if (urgentOpen) {
        if (!this.urgentStarted) {
          this.urgentStarted = true;
          urgent.start();
        } else if (this.urgentPaused) {
          await urgent.resume();
        }
        this.urgentPaused = false;
        if (!first) log.info('止めていた理由がなくなったので、急ぎの変換を再開した');
      } else {
        if (this.urgentStarted && !this.urgentPaused) await urgent.pause();
        this.urgentPaused = true;
        log.info(
          this.unavailable
            ? '使えるエンコーダーがないので、急ぎの変換も始めない'
            : '更新の合図が置かれているので、急ぎの変換も始めない（動いている変換は続ける）',
        );
      }
    }

    if (normalChanged) {
      if (normalOpen) {
        if (!this.started) {
          this.started = true;
          normal.start();
        } else if (this.paused) {
          await normal.resume();
        }
        this.paused = false;
        log.info(
          first
            ? '変換を始めた'
            : windowChanged
              ? '変換する時間帯に入ったので、変換を再開した'
              : '止めていた理由がなくなったので、変換を再開した',
        );
        return;
      }
      if (this.started && !this.paused) await normal.pause();
      this.paused = true;
      if (this.unavailable) {
        log.info('使えるエンコーダーがないので、変換を始めない');
      } else if (this.draining) {
        log.info('更新の合図が置かれているので、変換を始めない（動いている変換は続ける）');
      } else {
        log.info(
          { windowStart: settings.windowStart, windowEnd: settings.windowEnd },
          '変換する時間帯の外なので、急ぎでない変換を始めない',
        );
      }
    }
  }
}
