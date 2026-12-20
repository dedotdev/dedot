import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStatus, JsonRpcRequest, JsonRpcResponseNotification } from '../../types.js';
import { SubscriptionProvider } from '../SubscriptionProvider.js';

class MockSubscriptionProvider extends SubscriptionProvider {
  public sentRequests: JsonRpcRequest[] = [];
  public onDoSend?: (request: JsonRpcRequest) => void | Promise<void>;

  constructor() {
    super();
    this._setStatus('connected');
  }

  public setStatus(status: ConnectionStatus) {
    this._setStatus(status);
  }

  protected override async doSend(request: JsonRpcRequest): Promise<void> {
    this.sentRequests.push(request);
    await this.onDoSend?.(request);
  }

  public receiveResponse(id: number, result: any) {
    this._onReceiveResponse(JSON.stringify({ id, jsonrpc: '2.0', result }));
  }

  public receiveNotification(method: string, subscription: string, result: any) {
    const notification: JsonRpcResponseNotification = {
      jsonrpc: '2.0',
      method,
      params: { subscription, result },
    };
    this._onReceiveResponse(JSON.stringify(notification));
  }

  public get pendingNotifications() {
    return this._pendingNotifications;
  }

  public get unsubscribedSubkeys() {
    return this._unsubscribedSubkeys;
  }

  public cleanUp() {
    this._cleanUp();
  }
}

describe('SubscriptionProvider', () => {
  let provider: MockSubscriptionProvider;

  beforeEach(() => {
    provider = new MockSubscriptionProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('buffers early notifications before subscribe resolves and delivers them once registered', async () => {
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        // Server sends notification before the subscribe response
        provider.receiveNotification('chain_newHead', 'sub-1', { number: 1 });
        provider.receiveResponse(req.id as number, 'sub-1');
      }
    };

    const callback = vi.fn();
    await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      callback,
    );

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(null, { number: 1 }, expect.objectContaining({ subscriptionId: 'sub-1' }));
    expect(provider.pendingNotifications).toEqual({});
  });

  it('drops late in-flight notifications after unsubscribe instead of buffering them', async () => {
    let unsubRequestId: number | undefined;
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        provider.receiveResponse(req.id as number, 'sub-1');
      } else if (req.method === 'chain_unsubscribeNewHeads') {
        unsubRequestId = req.id as number;
        // Leave unsubscribe RPC in flight to simulate late notifications arriving first
      }
    };

    const callback = vi.fn();
    const sub = await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      callback,
    );

    provider.receiveNotification('chain_newHead', 'sub-1', { number: 1 });
    expect(callback).toHaveBeenCalledTimes(1);

    // Start unsubscribing (RPC still in flight)
    const unsubPromise = sub.unsubscribe();

    // Late notifications arrive before the server processes unsubscribe
    provider.receiveNotification('chain_newHead', 'sub-1', { number: 2 });
    provider.receiveNotification('chain_newHead', 'sub-1', { number: 3 });

    expect(callback).toHaveBeenCalledTimes(1);
    expect(provider.pendingNotifications).toEqual({});

    // Complete unsubscribe RPC and send one more late notification
    provider.receiveResponse(unsubRequestId!, true);
    await unsubPromise;

    provider.receiveNotification('chain_newHead', 'sub-1', { number: 4 });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(provider.pendingNotifications).toEqual({});
  });

  it('drops remaining buffered notifications if callback unsubscribes during initial drain', async () => {
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        provider.receiveNotification('chain_newHead', 'sub-1', { number: 1 });
        provider.receiveNotification('chain_newHead', 'sub-1', { number: 2 });
        provider.receiveResponse(req.id as number, 'sub-1');
      } else if (req.method === 'chain_unsubscribeNewHeads') {
        provider.receiveResponse(req.id as number, true);
      }
    };

    const callback = vi.fn((_err, _result, subscription) => {
      subscription.unsubscribe();
    });

    await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      callback,
    );

    expect(callback).toHaveBeenCalledTimes(1);
    expect(provider.pendingNotifications).toEqual({});
  });

  it('allows resubscribing when the server reuses a previously unsubscribed subscriptionId', async () => {
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        provider.receiveResponse(req.id as number, 'reused-id');
      } else if (req.method === 'chain_unsubscribeNewHeads') {
        provider.receiveResponse(req.id as number, true);
      }
    };

    const cb1 = vi.fn();
    const sub1 = await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      cb1,
    );
    await sub1.unsubscribe();

    const cb2 = vi.fn();
    await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      cb2,
    );

    // Calling old sub1.unsubscribe() again must not remove the active sub2 or send another unsubscribe RPC
    const sentBefore = provider.sentRequests.length;
    await sub1.unsubscribe();
    expect(provider.sentRequests.length).toBe(sentBefore);

    provider.receiveNotification('chain_newHead', 'reused-id', { number: 10 });
    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledWith(null, { number: 10 }, expect.objectContaining({ subscriptionId: 'reused-id' }));
  });

  it('delivers back-to-back initial notification arriving in the same tick as subscribe response on a reused id', async () => {
    let subscribeCount = 0;
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        subscribeCount += 1;
        provider.receiveResponse(req.id as number, 'reused-id');
        if (subscribeCount === 2) {
          // Arrives synchronously in the same TCP buffer / tick before await this.send() resumes
          provider.receiveNotification('chain_newHead', 'reused-id', { number: 42 });
        }
      } else if (req.method === 'chain_unsubscribeNewHeads') {
        provider.receiveResponse(req.id as number, true);
      }
    };

    const cb1 = vi.fn();
    const sub1 = await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      cb1,
    );
    await sub1.unsubscribe();

    const cb2 = vi.fn();
    await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      cb2,
    );

    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledWith(null, { number: 42 }, expect.objectContaining({ subscriptionId: 'reused-id' }));
    expect(provider.pendingNotifications).toEqual({});
  });

  it('bounds and expires tracked unsubscribed subkeys and clears them on cleanup', async () => {
    vi.useFakeTimers();

    let nextId = 0;
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        provider.receiveResponse(req.id as number, `sub-${++nextId}`);
      } else if (req.method === 'chain_unsubscribeNewHeads') {
        provider.receiveResponse(req.id as number, true);
      }
    };

    const sub = await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      vi.fn(),
    );
    await sub.unsubscribe();
    expect(provider.unsubscribedSubkeys.has('chain_newHead::sub-1')).toBe(true);

    // Expires after TTL (60s)
    vi.advanceTimersByTime(60_001);
    expect(provider.unsubscribedSubkeys.has('chain_newHead::sub-1')).toBe(false);

    // Bounded capacity (1024)
    for (let i = 0; i < 1100; i++) {
      const s = await provider.subscribe(
        {
          subname: 'chain_newHead',
          subscribe: 'chain_subscribeNewHeads',
          params: [],
          unsubscribe: 'chain_unsubscribeNewHeads',
        },
        vi.fn(),
      );
      await s.unsubscribe();
    }
    expect(provider.unsubscribedSubkeys.length).toBeLessThanOrEqual(1024);

    // Cleared on _cleanUp()
    provider.cleanUp();
    expect(provider.unsubscribedSubkeys.length).toBe(0);
    expect(provider.pendingNotifications).toEqual({});
  });

  it('removes local state without sending unsubscribe RPC or recording subkey when disconnected', async () => {
    provider.onDoSend = (req) => {
      if (req.method === 'chain_subscribeNewHeads') {
        provider.receiveResponse(req.id as number, 'sub-1');
      }
    };

    const sub = await provider.subscribe(
      {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      },
      vi.fn(),
    );

    const sentBefore = provider.sentRequests.length;
    provider.setStatus('disconnected');

    await sub.unsubscribe();

    expect(provider.sentRequests.length).toBe(sentBefore);
    expect(provider.unsubscribedSubkeys.has('chain_newHead::sub-1')).toBe(false);
  });
});
