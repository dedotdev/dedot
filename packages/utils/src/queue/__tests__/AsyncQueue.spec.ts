import { deferred, noop } from '@dedot/utils';
import { describe, it, beforeEach, expect, vi } from 'vitest';
import { AsyncQueue, AsyncQueueCancelledError } from '../AsyncQueue.js';

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('AsyncQueue', () => {
  let queue: AsyncQueue;

  beforeEach(() => {
    queue = new AsyncQueue();
  });

  it('should process works in sequence', async () => {
    let result: number = 0;
    const work = async () => {
      return new Promise<number>((resolve) => {
        setTimeout(() => {
          result += 10;

          resolve(result);
        }, 100);
      });
    };

    [...Array(5)].forEach(() => queue.enqueue(work));
    const final = await queue.enqueue(work);

    expect(final).toEqual(60);
  });

  it('should clear the queue', async () => {
    const work = async () => 'result';

    queue.enqueue(work).catch(noop);
    const pending1 = queue.enqueue(work);
    const pending2 = queue.enqueue(work);

    expect(queue.size).toBe(2); // one work is in progress doesn't count

    queue.clear();

    expect(queue.size).toBe(0);
    await expect(pending1).rejects.toThrow(AsyncQueueCancelledError);
    await expect(pending1).rejects.toThrow('Queue cleaned');
    await expect(pending2).rejects.toThrow(AsyncQueueCancelledError);
  });

  it('should cancel the current work', async () => {
    const work = async () => new Promise((resolve) => setTimeout(() => resolve('result'), 100));
    const resultPromise = queue.enqueue(work);
    queue.cancelCurrentWork();

    await expect(resultPromise).rejects.toThrow(AsyncQueueCancelledError);
    await expect(resultPromise).rejects.toThrow('Work cancelled');
  });

  it('should cancel the queue', async () => {
    const work = async () => new Promise((resolve) => setTimeout(() => resolve('result'), 100));
    const resultPromise = queue.enqueue(work);
    const pending1 = queue.enqueue(work);
    const pending2 = queue.enqueue(work);

    expect(queue.size).toBe(2);

    queue.cancel();

    await expect(resultPromise).rejects.toThrow(AsyncQueueCancelledError);
    await expect(resultPromise).rejects.toThrow('Work cancelled');
    await expect(pending1).rejects.toThrow('Queue cleaned');
    await expect(pending2).rejects.toThrow('Queue cleaned');
    expect(queue.size).toBe(0);
  });

  it('should not start pending works when cancel() is called', async () => {
    const d1 = deferred<string>();
    const pendingWork = vi.fn(async () => 'pending');

    const p1 = queue.enqueue(() => d1.promise);
    const p2 = queue.enqueue(pendingWork);

    queue.cancel();

    await expect(p1).rejects.toThrow('Work cancelled');
    await expect(p2).rejects.toThrow('Queue cleaned');
    expect(pendingWork).not.toHaveBeenCalled();

    d1.resolve('late');
    await flushMicrotasks();
    expect(pendingWork).not.toHaveBeenCalled();
  });

  it('should preserve sequential execution when reused after cancel()', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const events: string[] = [];

    const p1 = queue.enqueue(async () => {
      events.push('start1');
      const res = await d1.promise;
      events.push('end1');
      return res;
    });

    queue.cancel();
    await expect(p1).rejects.toThrow('Work cancelled');

    const p2 = queue.enqueue(async () => {
      events.push('start2');
      const res = await d2.promise;
      events.push('end2');
      return res;
    });
    const p3 = queue.enqueue(async () => {
      events.push('start3');
      events.push('end3');
      return 'result3';
    });

    expect(queue.isWorking).toBe(true);
    expect(queue.size).toBe(1);
    expect(events).toEqual(['start1', 'start2']);

    // Cancelled work1 settles while work2 is still running: must not clobber work2 or start work3
    d1.resolve('result1');
    await flushMicrotasks();

    expect(queue.isWorking).toBe(true);
    expect(queue.size).toBe(1);
    expect(events).toEqual(['start1', 'start2', 'end1']);

    // Once work2 settles, work3 should run sequentially
    d2.resolve('result2');
    await expect(p2).resolves.toBe('result2');
    await expect(p3).resolves.toBe('result3');

    expect(queue.isWorking).toBe(false);
    expect(queue.size).toBe(0);
    expect(events).toEqual(['start1', 'start2', 'end1', 'end2', 'start3', 'end3']);
  });

  it('should not clobber active work when a cancelled work rejects later', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const events: string[] = [];

    const p1 = queue.enqueue(() => d1.promise);
    queue.cancelCurrentWork();
    await expect(p1).rejects.toThrow('Work cancelled');

    const p2 = queue.enqueue(async () => {
      events.push('start2');
      await d2.promise;
      events.push('end2');
      return 'result2';
    });
    const p3 = queue.enqueue(async () => {
      events.push('start3');
      return 'result3';
    });

    d1.reject(new Error('late rejection'));
    await flushMicrotasks();

    expect(queue.isWorking).toBe(true);
    expect(queue.size).toBe(1);
    expect(events).toEqual(['start2']);

    d2.resolve('done');
    await expect(p2).resolves.toBe('result2');
    await expect(p3).resolves.toBe('result3');
    expect(events).toEqual(['start2', 'end2', 'start3']);
  });

  it('should dequeue next queued work when cancelCurrentWork() is called', async () => {
    const d1 = deferred<string>();
    const d2 = deferred<string>();
    const events: string[] = [];

    const p1 = queue.enqueue(() => d1.promise);
    const p2 = queue.enqueue(async () => {
      events.push('start2');
      await d2.promise;
      events.push('end2');
      return 'result2';
    });
    const p3 = queue.enqueue(async () => {
      events.push('start3');
      return 'result3';
    });

    queue.cancelCurrentWork();
    await expect(p1).rejects.toThrow('Work cancelled');

    expect(queue.isWorking).toBe(true);
    expect(queue.size).toBe(1);
    expect(events).toEqual(['start2']);

    // Settling cancelled work1 must not start work3 before work2 finishes
    d1.resolve('late');
    await flushMicrotasks();
    expect(events).toEqual(['start2']);

    d2.resolve('done');
    await expect(p2).resolves.toBe('result2');
    await expect(p3).resolves.toBe('result3');
    expect(events).toEqual(['start2', 'end2', 'start3']);
  });

  it('should handle a work cancelling itself and keep queue usable', async () => {
    const p1 = queue.enqueue(async (q: AsyncQueue) => {
      q.cancel();
      return 'ignored';
    });

    await expect(p1).rejects.toThrow('Work cancelled');
    expect(queue.isWorking).toBe(false);

    const p2 = queue.enqueue(async () => 'after-self-cancel');
    await expect(p2).resolves.toBe('after-self-cancel');
    expect(queue.isWorking).toBe(false);
  });
});
