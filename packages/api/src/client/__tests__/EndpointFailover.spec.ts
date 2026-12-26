import { MaxRetryAttemptedError, WsProvider, type WsProviderOptions } from '@dedot/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseSubstrateClient } from '../BaseSubstrateClient.js';
import { LegacyClient } from '../LegacyClient.js';
import { V2Client } from '../V2Client.js';

type Responder = (endpoint: string, method: string, params: any[], socket: FakeSocket) => any;

// A websocket that opens on its own and answers every request through the responder,
// so the real WsProvider reconnection logic runs without any network
class FakeSocket {
  onopen: any = null;
  onclose: any = null;
  onmessage: any = null;
  onerror: any = null;
  readyState = 0;

  constructor(
    public url: string,
    private respond: Responder,
    down = false,
  ) {
    setTimeout(() => {
      if (down) {
        this.readyState = 3;
        this.onerror?.({ type: 'error' });
        this.onclose?.({ code: 1006, reason: '' });
        return;
      }

      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }

  // Drop the connection from the remote side
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: '' });
  }

  send(data: string) {
    const { id, method, params } = JSON.parse(data);

    setTimeout(() => {
      if (this.readyState !== 1) return;

      const result = this.respond(this.url, method, params, this);
      if (this.readyState !== 1) return;

      this.onmessage?.({
        data: JSON.stringify({ jsonrpc: '2.0', id, result }),
      });
    }, 0);
  }

  close(code?: number) {
    if (this.readyState === 3) return;
    this.readyState = 3;

    // No status code is what a real socket reports for `close()` without arguments
    setTimeout(() => this.onclose?.({ code: code ?? 1005, reason: '' }), 0);
  }
}

class FakeWsProvider extends WsProvider {
  sockets: FakeSocket[] = [];
  // Every endpoint refuses connections while set
  down = false;

  constructor(
    options: WsProviderOptions,
    private respond: Responder,
  ) {
    super(options);
  }

  protected override createWebSocket(endpoint: string): any {
    const socket = new FakeSocket(endpoint, this.respond, this.down);
    this.sockets.push(socket);
    return socket;
  }

  get visited(): string[] {
    return this.sockets.map((s) => s.url);
  }
}

const BAD_1 = 'ws://bad-1';
const BAD_2 = 'ws://bad-2';
const GOOD = 'ws://good';

// Every endpoint connects and answers, the bad ones just answer with something unusable
const respond: Responder = (endpoint) => (endpoint === GOOD ? 'good' : 'bad');

class TestClient extends BaseSubstrateClient {
  subscribed = false;
  initializations = 0;

  constructor(provider: WsProvider) {
    super('legacy', { provider, cacheMetadata: false, stalingDetectionTimeout: 0 } as any);
  }

  // Same shape as the real clients: one-off setup is only done on the first initialization,
  // which is recognized by the genesis hash not being known yet
  protected override async doInitialize() {
    this.initializations += 1;
    const shouldInitialize = !this._genesisHash;

    this._genesisHash = '0x00';

    const chain = await this.rpc.system_chain();
    if (chain !== 'good') throw new Error(`cannot initialize, endpoint answered: ${chain}`);

    if (shouldInitialize) {
      this.subscribed = true;
    }
  }

  get query(): any {
    return {};
  }

  get tx(): any {
    return {};
  }

  protected callAt(): any {
    return {};
  }

  at(): any {
    return Promise.resolve({});
  }
}

describe('Endpoint failover on initialization failures', () => {
  let client: TestClient | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await client?.disconnect().catch(() => {});
    client = undefined;
  });

  const silenceLogs = () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  };

  it('moves on to a healthy endpoint when the first one cannot be initialized', async () => {
    silenceLogs();
    // Always pick the first candidate, so the bad endpoint is tried first
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 20 }, respond);
    client = new TestClient(provider);

    await expect(client.connect()).resolves.toBe(client);
    expect(provider.visited).toEqual([BAD_1, GOOD]);
  });

  it('starts over from scratch on the next endpoint after a half-finished initialization', async () => {
    silenceLogs();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 20 }, respond);
    client = new TestClient(provider);

    await client.connect();

    // The failed attempt already recorded the genesis hash; if that leaked into the second attempt
    // it would be mistaken for a reconnect and the one-off setup would be skipped for good
    expect(client.initializations).toBe(2);
    expect(client.subscribed).toBe(true);
  });

  it('does not bounce between unusable endpoints when a healthy one is left to try', async () => {
    silenceLogs();
    // Worst case: always pick the first candidate
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const provider = new FakeWsProvider({ endpoint: [BAD_1, BAD_2, GOOD], retryDelayMs: 20 }, respond);
    client = new TestClient(provider);

    await client.connect();

    // Both bad endpoints answer requests, which must not make the provider forget
    // the one that failed before - otherwise it would go BAD_1, BAD_2, BAD_1, BAD_2, ...
    expect(provider.visited).toEqual([BAD_1, BAD_2, GOOD]);
  });

  it('gives up after maxRetryAttempts when no endpoint can be initialized', async () => {
    silenceLogs();

    const retryDelayMs = 100;
    const provider = new FakeWsProvider({ endpoint: [BAD_1, BAD_2], retryDelayMs, maxRetryAttempts: 2 }, respond);
    client = new TestClient(provider);

    const startedAt = Date.now();
    await expect(client.connect()).rejects.toThrow('cannot initialize, endpoint answered: bad');

    // Initial attempt + 2 switches. The endpoints answer every request, which keeps resetting the
    // provider's own attempt counter, so the client has to do the counting.
    expect(provider.sockets.length).toBe(3);
    // The first switch is immediate, the second one waits for the retry delay
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(retryDelayMs - 10);
  }, 5_000);

  describe('first connection without maxRetryAttempts', () => {
    it('goes through every endpoint, then rejects with the init error', async () => {
      silenceLogs();

      const provider = new FakeWsProvider({ endpoint: [BAD_1, BAD_2], retryDelayMs: 20 }, respond);
      client = new TestClient(provider);

      await expect(client.connect()).rejects.toThrow('cannot initialize, endpoint answered: bad');
      // Both endpoints were tried, and it stopped when one of them failed for the second time
      expect(new Set(provider.visited)).toEqual(new Set([BAD_1, BAD_2]));
      expect(provider.visited.length).toBe(3);
    }, 5_000);

    it('rejects when the only endpoint fails to initialize a second time', async () => {
      silenceLogs();

      const provider = new FakeWsProvider({ endpoint: BAD_1, retryDelayMs: 20 }, respond);
      client = new TestClient(provider);

      await expect(client.connect()).rejects.toThrow('cannot initialize, endpoint answered: bad');
      expect(provider.visited).toEqual([BAD_1, BAD_1]);
    }, 5_000);

    it('keeps switching after the client has been ready once', async () => {
      silenceLogs();

      let healthy = true;
      const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 10 }, (endpoint) =>
        healthy && endpoint === GOOD ? 'good' : 'bad',
      );
      client = new TestClient(provider);
      await client.connect();

      // Every endpoint turns unusable and the connection drops: the client is past its first
      // connection, so it must keep looking instead of giving up after one pass
      const visitedWhenReady = provider.sockets.length;
      healthy = false;
      provider.sockets[provider.sockets.length - 1].close(1006);

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(provider.sockets.length).toBeGreaterThan(visitedWhenReady + 4);

      // And it recovers once an endpoint works again
      healthy = true;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await client.rpc.system_chain()).toBe('good');
      expect(client.status).toBe('connected');
    }, 5_000);
  });

  it('still rejects with MaxRetryAttemptedError when the endpoints cannot even be reached', async () => {
    silenceLogs();

    class UnreachableProvider extends FakeWsProvider {
      protected override createWebSocket(endpoint: string): any {
        const socket = super.createWebSocket(endpoint);
        // Fail the handshake instead of opening
        socket.readyState = 3;
        setTimeout(() => socket.onclose?.({ code: 1006, reason: '' }), 0);
        return socket;
      }
    }

    const provider = new UnreachableProvider(
      { endpoint: [BAD_1, BAD_2], retryDelayMs: 20, maxRetryAttempts: 2 },
      respond,
    );
    client = new TestClient(provider);

    await expect(client.connect()).rejects.toThrow(MaxRetryAttemptedError);
  }, 5_000);
});

describe('A failed connect()', () => {
  it('leaves nothing running: the connection is closed and no more attempts are made', async () => {
    const provider = new FakeWsProvider({ endpoint: [BAD_1, BAD_2], retryDelayMs: 20 }, respond);
    provider.on('error', () => {});
    const client = new TestClient(provider);

    await expect(client.connect()).rejects.toThrow('cannot initialize');

    expect(provider.status).toBe('disconnected');
    const attempts = provider.sockets.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(provider.sockets.length).toBe(attempts);
  });
});

describe('A connect() that cannot reach any endpoint', () => {
  it('rejects with MaxRetryAttemptedError, not with the clean-up that follows it', async () => {
    const provider = new FakeWsProvider({ endpoint: [BAD_1, BAD_2], retryDelayMs: 20 }, respond);
    provider.on('error', () => {});
    provider.down = true;
    const client = new TestClient(provider);

    const error = await client.connect().catch((e) => e);

    expect(error).toBeInstanceOf(MaxRetryAttemptedError);
    expect(provider.status).toBe('disconnected');
  });
});

describe('Disconnecting while the provider is reconnecting', () => {
  // Like V2Client, which unfollows chainHead before disconnecting
  class GoodbyeClient extends TestClient {
    goodbyes = 0;

    protected override async beforeDisconnect() {
      this.goodbyes += 1;
      await this.rpc.system_health();
    }
  }

  it('does not wait for a connection that might never come back', async () => {
    const provider = new FakeWsProvider({ endpoint: [GOOD], retryDelayMs: 20 }, respond);
    provider.on('error', () => {});
    const client = new GoodbyeClient(provider);
    await client.connect();

    // Every endpoint is down now, the provider keeps reconnecting
    provider.down = true;
    provider.sockets[0].drop();
    await new Promise((r) => setTimeout(r, 50));
    expect(provider.status).not.toBe('connected');

    const outcome = await Promise.race([
      client.disconnect().then(() => 'disconnected'),
      new Promise((r) => setTimeout(() => r('hung'), 1_000)),
    ]);

    expect(outcome).toBe('disconnected');
    expect(client.goodbyes).toBe(0);
    expect(provider.status).toBe('disconnected');

    // And no more attempts afterwards
    const attempts = provider.sockets.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(provider.sockets.length).toBe(attempts);
  });

  it('still says goodbye on a live connection', async () => {
    const provider = new FakeWsProvider({ endpoint: [GOOD], retryDelayMs: 20 }, respond);
    const client = new GoodbyeClient(provider);
    await client.connect();

    await client.disconnect();
    expect(client.goodbyes).toBe(1);
  });
});

describe('Connection dropped during initialization', () => {
  const v2Methods = [
    'chainHead_v1_follow',
    'chainHead_v1_unfollow',
    'chainHead_v1_header',
    'chainHead_v1_body',
    'chainHead_v1_storage',
    'chainHead_v1_call',
    'chainHead_v1_unpin',
    'chainHead_v1_continue',
    'chainHead_v1_stopOperation',
    'chainSpec_v1_genesisHash',
  ];

  const dropOnFollow: Responder = (_endpoint, method, _params, socket) => {
    if (method === 'rpc_methods') return { methods: v2Methods };
    if (method === 'chainHead_v1_follow') socket.drop();
    return null;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects V2Client.connect() instead of looping forever when an endpoint drops on follow (with maxRetryAttempts)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = new FakeWsProvider({ endpoint: BAD_1, retryDelayMs: 10, maxRetryAttempts: 2 }, dropOnFollow);
    provider.on('error', () => {});

    await expect(V2Client.new({ provider, stalingDetectionTimeout: 0 })).rejects.toThrow(/dropped while initializing/);
    // 1 initial + 2 retries + 1 reconnect that detects the 3rd drop and gives up
    expect(provider.sockets.length).toBeLessThanOrEqual(5);
    expect(provider.status).toBe('disconnected');
  }, 5_000);

  it('rejects V2Client.connect() when every endpoint drops during follow without maxRetryAttempts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = new FakeWsProvider({ endpoint: [BAD_1, BAD_2], retryDelayMs: 10 }, dropOnFollow);
    provider.on('error', () => {});

    await expect(V2Client.new({ provider, stalingDetectionTimeout: 0 })).rejects.toThrow(/dropped while initializing/);
    expect(new Set(provider.visited)).toEqual(new Set([BAD_1, BAD_2]));
    expect(provider.sockets.length).toBeLessThanOrEqual(5);
    expect(provider.status).toBe('disconnected');
  }, 5_000);

  it('rejects LegacyClient.connect() when the endpoint drops mid-initialization without maxRetryAttempts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = new FakeWsProvider({ endpoint: BAD_1, retryDelayMs: 10 }, (_ep, method, _params, socket) => {
      if (method === 'chain_getBlockHash') return '0x0000000000000000000000000000000000000000000000000000000000000000';
      if (method === 'state_getRuntimeVersion') socket.drop();
      return null;
    });
    provider.on('error', () => {});

    await expect(LegacyClient.new({ provider, stalingDetectionTimeout: 0 })).rejects.toThrow(
      /dropped while initializing/,
    );
    expect(provider.sockets.length).toBeLessThanOrEqual(4);
    expect(provider.status).toBe('disconnected');
  }, 5_000);
});
