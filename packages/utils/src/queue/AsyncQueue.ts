import { Deferred, deferred } from '../deferred.js';
import { DedotError } from '../error.js';
import { noop } from '../misc.js';

export type WorkItem<T = any> = (...args: any[]) => Promise<T> | T;
type Work = { work: WorkItem; defer: Deferred<any> };

/**
 * Thrown when queued or in-flight work in an `AsyncQueue` is cancelled via `clear()`,
 * `cancelCurrentWork()`, or `cancel()`.
 */
export class AsyncQueueCancelledError extends DedotError {
  name = 'AsyncQueueCancelledError';
}

/**
 * @name AsyncQueue
 * @description A queue to process async works in sequence,
 * only one work is processed at a time
 */
export class AsyncQueue {
  protected _works: Array<Work>;
  protected _working: boolean;
  protected _currentWork?: Work;

  constructor() {
    this._works = [];
    this._working = false;
  }

  /**
   * Enqueue a work to be processed
   *
   * @param work
   */
  enqueue<T = any>(work: WorkItem<T>): Promise<T> {
    const defer = deferred<T>();
    this._works.push({ work, defer });
    this.dequeue().catch(noop);

    return defer.promise;
  }

  /**
   * Clear the pending works queue
   */
  clear() {
    this._works.forEach(({ defer }) => {
      defer.reject(new AsyncQueueCancelledError('Queue cleaned'));
    });

    this._works = [];
  }

  /**
   * Cancel the current work & clear the queue
   */
  cancel() {
    this.#cancelCurrentWork(false);
    this.clear();
  }

  /**
   * Cancel the current work if there is any work is going on
   */
  cancelCurrentWork() {
    this.#cancelCurrentWork(true);
  }

  #cancelCurrentWork(dequeueNext: boolean) {
    if (!this._currentWork) return;

    const current = this._currentWork;
    this._currentWork = undefined;
    this._working = false;
    current.defer.reject(new AsyncQueueCancelledError('Work cancelled'));

    if (dequeueNext) {
      this.dequeue().catch(noop);
    }
  }

  get size() {
    return this._works.length;
  }

  get isWorking() {
    return this._working;
  }

  protected async dequeue(): Promise<void> {
    if (this._working) return;

    const currentWork = this._works.shift();
    if (!currentWork) return;

    this._currentWork = currentWork;
    this._working = true;

    const { defer, work } = currentWork;
    let settledAsCurrent = false;

    try {
      const result = await work(this);
      if (this._currentWork !== currentWork) return;

      settledAsCurrent = true;
      this._working = false;
      this._currentWork = undefined;
      defer.resolve(result);
    } catch (e: any) {
      if (this._currentWork !== currentWork) return;

      settledAsCurrent = true;
      this._working = false;
      this._currentWork = undefined;
      defer.reject(e);
    } finally {
      if (settledAsCurrent) {
        this.dequeue().catch(noop);
      }
    }
  }
}
