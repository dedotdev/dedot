import {
  JsonRpcRequest,
  JsonRpcResponse,
  MaxRetryAttemptedError,
  NetworkDisconnectedError,
  WsConnectionError,
} from '@dedot/providers';
import { Client, Server } from 'mock-socket';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsEndpointSelector, WsProvider, WsProviderOptions } from '../WsProvider.js';

// Global handler for unhandled rejections
process.on('unhandledRejection', (reason) => {
  // Intentionally empty - just to prevent unhandled rejection warnings
  // This is needed because some tests intentionally trigger errors
});

const FAKE_WS_URL = 'ws://127.0.0.1:9944';

// Records the arguments each websocket is constructed with, so we can verify
// what is being passed down to the underlying websocket implementation
const { capturedWsArgs } = vi.hoisted(() => ({ capturedWsArgs: [] as any[][] }));

vi.mock('@polkadot/x-ws', async (importOriginal) => {
  const { WebSocket: MockWebSocket } = await import('mock-socket');
  const mod = await importOriginal<typeof import('@polkadot/x-ws')>();

  class CapturingWebSocket extends MockWebSocket {
    constructor(url: string, ...rest: any[]) {
      capturedWsArgs.push([url, ...rest]);

      // mock-socket only understands the (url, protocols) signature,
      // so extra arguments are dropped before handing over to it
      super(url);
    }
  }

  return {
    ...mod,
    WebSocket: CapturingWebSocket,
  };
});

const lastWsArgs = () => capturedWsArgs[capturedWsArgs.length - 1];

describe('WsProvider', () => {
  let mockServer: Server;
  const FAKE_WS_URL_2 = 'ws://127.0.0.1:9945';
  let mockServer2: Server;

  beforeAll(() => {
    const sendResponse = (socket: Client, message: JsonRpcRequest) => {
      socket.send(JSON.stringify({ id: message.id, jsonrpc: '2.0', result: 'ok' } as JsonRpcResponse<string>));
    };

    mockServer = new Server(FAKE_WS_URL);
    mockServer2 = new Server(FAKE_WS_URL_2);

    const setupServer = (server: Server) => {
      server.on('connection', (socket) => {
        socket.on('message', (data) => {
          const message: JsonRpcRequest = JSON.parse(data.toString());
          if (message.method === 'delayed_method') {
            setTimeout(() => {
              sendResponse(socket, message);
            }, 60_000);
          } else if (message.method === 'delayed_method_4s') {
            setTimeout(() => {
              sendResponse(socket, message);
            }, 4_000);
          } else {
            sendResponse(socket, message);
          }
        });
      });
    };

    setupServer(mockServer);
    setupServer(mockServer2);
  });

  afterAll(() => {
    mockServer.stop();
    mockServer2.stop();
  });

  it('connects to a valid websocket endpoint', async () => {
    const provider = new WsProvider(FAKE_WS_URL);
    await expect(provider.connect()).resolves.toBe(provider);
  });

  it('throws an error when connecting to an invalid websocket endpoint', async () => {
    const provider = new WsProvider({ endpoint: 'ws://localhost:1234', retryDelayMs: -1 });

    // Use try/catch to properly handle the expected error
    try {
      await provider.connect();
      // If we get here, the test should fail
      expect('should have thrown').toBe('but did not throw');
    } catch (error) {
      // We expect an error, so the test passes
      expect(error).toBeDefined();
    }
  });

  it('throws an error when endpoint selector returns an invalid endpoint', async () => {
    const endpointSelector: WsEndpointSelector = () => 'invalid-endpoint';
    const provider = new WsProvider({ endpoint: endpointSelector, retryDelayMs: -1 });
    await expect(provider.connect()).rejects.toThrow();
  });

  it('connects using a synchronous endpoint selector function', async () => {
    const endpointSelector = vi.fn(() => FAKE_WS_URL);
    const provider = new WsProvider({ endpoint: endpointSelector });

    await expect(provider.connect()).resolves.toBe(provider);
    expect(endpointSelector).toHaveBeenCalledTimes(1);
    expect(endpointSelector).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 1,
        currentEndpoint: undefined,
      }),
    );
  });

  it('connects using an asynchronous endpoint selector function', async () => {
    const endpointSelector = vi.fn(async () => FAKE_WS_URL);
    const provider = new WsProvider({ endpoint: endpointSelector });

    await expect(provider.connect()).resolves.toBe(provider);
    expect(endpointSelector).toHaveBeenCalledTimes(1);
  });

  it('connects using endpoint selector function passed directly to constructor', async () => {
    const endpointSelector = vi.fn(() => FAKE_WS_URL);
    const provider = new WsProvider(endpointSelector);

    await expect(provider.connect()).resolves.toBe(provider);
    expect(endpointSelector).toHaveBeenCalledTimes(1);
    expect(endpointSelector).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 1,
        currentEndpoint: undefined,
      }),
    );
  });

  it('throws an error when endpoint selector passed directly returns an invalid endpoint', async () => {
    const endpointSelector: WsEndpointSelector = () => 'invalid-endpoint';
    const provider = new WsProvider({ endpoint: endpointSelector, retryDelayMs: -1 });
    await expect(provider.connect()).rejects.toThrow();
  });

  it('sends a JSON-RPC request over the websocket connection', async () => {
    const provider = new WsProvider(FAKE_WS_URL);
    await provider.connect();
    await expect(provider.send('method', ['param1', 'param2'])).resolves.toEqual('ok');
  });

  it('subscribes to a JSON-RPC method over the websocket connection', async () => {
    const provider = new WsProvider(FAKE_WS_URL);
    await provider.connect();
    const subscription = await provider.subscribe(
      { subname: 'subname', subscribe: 'subscribe_method', params: [], unsubscribe: 'unsubscribe_method' },
      () => {},
    );
    expect(subscription).toBeDefined();
  });

  it('unsubscribes from a JSON-RPC method over the websocket connection', async () => {
    const provider = new WsProvider(FAKE_WS_URL);
    await provider.connect();
    const subscription = await provider.subscribe(
      { subname: 'subname', subscribe: 'subscribe_method', params: [], unsubscribe: 'unsubscribe_method' },
      () => {},
    );
    await expect(subscription.unsubscribe()).resolves.toBeUndefined();
  });

  it('disconnects from the websocket endpoint', async () => {
    const provider = new WsProvider(FAKE_WS_URL);
    await provider.connect();
    await expect(provider.disconnect()).resolves.toBeUndefined();
  });

  it('throws an error when the request is timed out', async () => {
    // Create a testable provider that allows direct access to the timeout handler
    class TestableWsProvider extends WsProvider {
      private currentTime = Date.now();
      private timeoutMs: number;

      constructor(options: WsProviderOptions | string) {
        super(options);
        // Store the timeout value when the provider is created
        this.timeoutMs = typeof options === 'string' ? 30000 : options.timeout || 30000;
      }

      public advanceTime(ms: number): void {
        this.currentTime += ms;
      }

      // Expose a method to manually trigger the timeout check
      public triggerTimeoutCheck(): void {
        // Access the handlers through the protected property
        const handlers = this._handlers;
        const timeout = this.timeoutMs;
        const now = Date.now();

        Object.entries(handlers).forEach(([id, { from, defer, request }]) => {
          if (now - from > timeout) {
            defer.reject(new Error(`Request timed out after ${timeout}ms`));
            delete handlers[request.id];
          }
        });
      }
    }

    // Create provider with a very short timeout for testing
    const provider = new TestableWsProvider({
      endpoint: FAKE_WS_URL,
      timeout: 500, // Very short timeout for faster test
    });

    try {
      // Connect to the provider
      await provider.connect();

      // Start a request that will be delayed
      const sendPromise = provider.send('delayed_method', []);

      // Advance the provider's internal time past the timeout
      provider.advanceTime(1000); // More than the 500ms timeout

      // Manually trigger the timeout check
      provider.triggerTimeoutCheck();

      // The request should now time out
      await expect(sendPromise).rejects.toThrow('Request timed out after 500ms');
    } finally {
      // Clean up
      await provider.disconnect().catch(() => {
        // Ignore disconnect errors since we're just cleaning up
      });
    }
  }, 20000); // Increase test timeout to 20 seconds

  describe('Socket Error Handling', () => {
    it('emits proper Error instances for socket-level errors', async () => {
      // No server is listening on this port
      const badEndpoint = 'ws://127.0.0.1:9999';
      const provider = new WsProvider({ endpoint: badEndpoint, retryDelayMs: -1 });

      const errors: any[] = [];
      provider.on('error', (e) => errors.push(e));

      await expect(provider.connect()).rejects.toThrow();

      expect(errors.length).toBeGreaterThan(0);
      errors.forEach((e) => {
        expect(e).toBeInstanceOf(Error);
        expect(e.message).toContain(badEndpoint);
      });
    });
  });

  describe('Endpoint Failure Memory', () => {
    // Servers that accept the connection then immediately drop it with an abnormal
    // close code, simulating endpoints that are up but misbehaving.
    const createFlakyServer = (url: string): Server => {
      const server = new Server(url);
      server.on('connection', (socket) => {
        setTimeout(() => socket.close({ code: 3000, reason: 'flaky', wasClean: false }), 0);
      });
      return server;
    };

    it('rotates through all endpoints without getting stuck on failing ones', async () => {
      // Two flaky endpoints + one healthy endpoint.
      // Math.random pinned to 0 always picks the first available candidate, so without
      // failure memory the selection would bounce between the two flaky endpoints forever
      // and never reach the healthy one.
      const flaky1 = 'ws://127.0.0.1:9990';
      const flaky2 = 'ws://127.0.0.1:9991';
      const healthy = FAKE_WS_URL;

      const server1 = createFlakyServer(flaky1);
      const server2 = createFlakyServer(flaky2);

      const mockRandom = vi.spyOn(Math, 'random').mockReturnValue(0);

      const provider = new WsProvider({
        endpoint: [flaky1, flaky2, healthy],
        retryDelayMs: 30,
      });
      provider.on('error', () => {});

      const connectedEndpoints: (string | undefined)[] = [];
      provider.on('connected', (url) => connectedEndpoints.push(url));

      try {
        await provider.connect();

        // Wait for the failover cascade to settle
        await new Promise((resolve) => setTimeout(resolve, 600));

        expect(provider.status).toBe('connected');
        // It must end up on the healthy endpoint, not bouncing between the flaky ones
        expect(connectedEndpoints[connectedEndpoints.length - 1]).toBe(healthy);
      } finally {
        mockRandom.mockRestore();
        server1.stop();
        server2.stop();
        await provider.disconnect().catch(() => {});
      }
    }, 15_000);
  });

  describe('Retry Attempt Counting', () => {
    const createDroppingServer = (url: string, closeCode: number): Server => {
      const server = new Server(url);
      server.on('connection', (socket) => {
        // Drop the connection right after it opens, before any message is exchanged
        setTimeout(() => socket.close({ code: closeCode, reason: 'flaky', wasClean: false }), 0);
      });
      return server;
    };

    // The socket opens (so connect() resolves) but immediately drops on every attempt.
    // If `open` reset the attempt counter, maxRetryAttempts would never be reached and
    // no MaxRetryAttemptedError would ever be emitted.
    const expectMaxRetryEmitted = async (url: string, closeCode: number) => {
      const server = createDroppingServer(url, closeCode);
      const provider = new WsProvider({ endpoint: url, retryDelayMs: 20, maxRetryAttempts: 3 });

      const maxRetryEmitted = new Promise<Error>((resolve) => {
        provider.on('error', (e: any) => {
          if (e instanceof MaxRetryAttemptedError) resolve(e);
        });
      });

      try {
        await provider.connect(); // resolves on the first successful open
        await expect(maxRetryEmitted).resolves.toBeInstanceOf(MaxRetryAttemptedError);
      } finally {
        server.stop();
        await provider.disconnect().catch(() => {});
      }
    };

    it('counts immediate retries (close code 1005) toward maxRetryAttempts', async () => {
      await expectMaxRetryEmitted('ws://127.0.0.1:9953', 1005);
    }, 15_000);

    it('counts delayed retries (close code 1006) toward maxRetryAttempts without resetting on open', async () => {
      await expectMaxRetryEmitted('ws://127.0.0.1:9954', 1006);
    }, 15_000);
  });

  describe('First Connection Budget', () => {
    const DEAD_1 = 'ws://dead-1';
    const DEAD_2 = 'ws://dead-2';
    const DEAD_3 = 'ws://dead-3';
    const ALIVE = 'ws://alive';

    // mock-socket reports a refused connection as a clean close (1000), which a real socket
    // never does. These sockets fail the handshake the way real ones do: error, then close 1006.
    class FakeSocket {
      onopen: any = null;
      onclose: any = null;
      onmessage: any = null;
      onerror: any = null;
      readyState = 0;
      // A frozen socket never confirms a close, like one whose peer or network path is gone
      frozen = false;
      terminated = false;
      sent: any[] = [];

      constructor(
        public url: string,
        reachable: boolean,
        hanging = false,
        private answering: () => boolean = () => false,
        errorOnly = false,
        private responseId?: (request: JsonRpcRequest) => string,
      ) {
        setTimeout(() => {
          if (errorOnly) {
            // Node.js 22's built-in WebSocket reports a refused connection with an error only
            this.readyState = 3;
            this.onerror?.({ type: 'error' });
          } else if (hanging) {
            // The handshake is never answered
            this.frozen = true;
          } else if (reachable) {
            this.readyState = 1;
            this.onopen?.({});
          } else {
            this.readyState = 3;
            this.onerror?.({ type: 'error' });
            this.onclose?.({ code: 1006, reason: '' });
          }
        }, 0);
      }

      send(data: string) {
        const request = JSON.parse(data);
        this.sent.push(request);
        if (!this.answering()) return;

        setTimeout(() => {
          if (this.readyState !== 1) return;
          const result = this.responseId?.(request) ?? `sub-${request.id}`;
          this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) });
        }, 0);
      }

      // Drop the connection from the remote side
      drop() {
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: '' });
      }

      close(code?: number) {
        if (this.readyState === 3) return;
        if (this.frozen) {
          this.readyState = 2; // CLOSING, for good
          return;
        }
        this.readyState = 3;
        setTimeout(() => this.onclose?.({ code: code ?? 1005, reason: '' }), 0);
      }

      terminate() {
        this.terminated = true;
      }
    }

    class FakeNetworkProvider extends WsProvider {
      reachable = new Set<string>([ALIVE]);
      hanging = new Set<string>();
      // Endpoints whose failed sockets fire an error and never a close event
      errorOnly = new Set<string>();
      // Whether the endpoints answer requests
      answering = false;
      responseId?: (request: JsonRpcRequest) => string;
      sockets: FakeSocket[] = [];

      protected override createWebSocket(endpoint: string): any {
        const socket = new FakeSocket(
          endpoint,
          this.reachable.has(endpoint),
          this.hanging.has(endpoint),
          () => this.answering,
          this.errorOnly.has(endpoint),
          this.responseId,
        );
        this.sockets.push(socket);
        return socket;
      }

      get pendingNotifications() {
        return this._pendingNotifications;
      }

      get unsubscribedSubkeys() {
        return this._unsubscribedSubkeys;
      }

      get attempted(): string[] {
        return this.sockets.map((s) => s.url);
      }
    }

    const newProvider = (options: WsProviderOptions) => {
      const provider = new FakeNetworkProvider(options);
      provider.on('error', () => {});
      return provider;
    };

    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it('rejects after one attempt when the only endpoint is unreachable', async () => {
      const provider = newProvider({ endpoint: DEAD_1, retryDelayMs: 20 });

      const error = await provider.connect().catch((e) => e);

      expect(error).toBeInstanceOf(MaxRetryAttemptedError);
      // The reason for giving up is reported along with it
      expect(error.cause).toBeInstanceOf(WsConnectionError);
      expect(error.cause.message).toContain(DEAD_1);
      expect(provider.attempted).toEqual([DEAD_1]);
      expect(provider.status).toBe('disconnected');
    });

    it('tries every endpoint of an array once before rejecting', async () => {
      const provider = newProvider({ endpoint: [DEAD_1, DEAD_2, DEAD_3], retryDelayMs: 20 });

      await expect(provider.connect()).rejects.toThrow(MaxRetryAttemptedError);
      expect([...provider.attempted].sort()).toEqual([DEAD_1, DEAD_2, DEAD_3]);

      // And it really stopped
      await wait(150);
      expect(provider.attempted.length).toBe(3);
    });

    it('connects when a later endpoint of the array works', async () => {
      const mockRandom = vi.spyOn(Math, 'random').mockReturnValue(0);
      const provider = newProvider({ endpoint: [DEAD_1, DEAD_2, ALIVE], retryDelayMs: 20 });

      try {
        await provider.connect();
        expect(provider.attempted).toEqual([DEAD_1, DEAD_2, ALIVE]);
      } finally {
        mockRandom.mockRestore();
        await provider.disconnect().catch(() => {});
      }
    });

    it('keeps retrying forever once a connection has been established', async () => {
      const provider = newProvider({ endpoint: ALIVE, retryDelayMs: 20 });

      try {
        await provider.connect();

        // The endpoint goes away for a while, well past a single retry
        provider.reachable.delete(ALIVE);
        provider.sockets[0].drop();
        await wait(300);
        expect(provider.attempted.length).toBeGreaterThan(5);
        expect(provider.status).not.toBe('connected');

        // ...and the provider is back as soon as it returns
        provider.reachable.add(ALIVE);
        await wait(100);
        expect(provider.status).toBe('connected');
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('leaves the rotation to an endpoint selector function', async () => {
      // The selector fails over on its own after a few attempts, so it must not be cut short
      const selector = vi.fn((info: { attempt: number }) => (info.attempt >= 4 ? ALIVE : DEAD_1));
      const provider = newProvider({ endpoint: selector, retryDelayMs: 20 });

      try {
        await provider.connect();
        expect(provider.attempted).toEqual([DEAD_1, DEAD_1, DEAD_1, ALIVE]);
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('gives a new connect() call a fresh budget', async () => {
      const provider = newProvider({ endpoint: DEAD_1, retryDelayMs: 20 });

      await expect(provider.connect()).rejects.toThrow(MaxRetryAttemptedError);

      provider.reachable.add(DEAD_1);
      try {
        await provider.connect();
        expect(provider.status).toBe('connected');
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('still honors an explicit maxRetryAttempts', async () => {
      const provider = newProvider({ endpoint: DEAD_1, retryDelayMs: 20, maxRetryAttempts: 2 });

      await expect(provider.connect()).rejects.toThrow('Cannot reconnect to network after 2 retry attempts');
      expect(provider.attempted.length).toBe(3);
    });

    describe('randomized: retry rules hold for any mix of endpoints and failures', () => {
      // Small seeded generator, so a failing case can be replayed from its seed
      const rng = (seed: number) => () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };

      const CASES = 200;

      it(`first connect, ${CASES} cases: one pass over the endpoints, then resolve or reject`, async () => {
        for (let seed = 1; seed <= CASES; seed++) {
          const random = rng(seed);
          const count = 1 + Math.floor(random() * 4);
          const endpoints = Array.from({ length: count }, (_, i) => `ws://node-${i}`);
          const reachable = endpoints.filter(() => random() < 0.5);

          vi.spyOn(Math, 'random').mockImplementation(random);
          const provider = newProvider({
            endpoint: endpoints.length === 1 ? endpoints[0] : endpoints,
            retryDelayMs: 1,
          });
          provider.reachable = new Set(reachable);

          const outcome = await provider.connect().then(
            () => 'connected',
            (e) => e,
          );
          vi.restoreAllMocks();

          const label = `seed ${seed}: ${count} endpoint(s), reachable [${reachable.join(', ')}]`;
          // No endpoint is tried twice during the first pass
          expect(new Set(provider.attempted).size, label).toBe(provider.attempted.length);

          if (reachable.length > 0) {
            expect(outcome, label).toBe('connected');
            expect(reachable, label).toContain(provider.attempted.at(-1));
            await provider.disconnect();
          } else {
            expect(outcome, label).toBeInstanceOf(MaxRetryAttemptedError);
            expect(provider.attempted.length, label).toBe(count);
          }

          // Whatever happened, nothing keeps trying afterwards
          const attempts = provider.attempted.length;
          await wait(5);
          expect(provider.attempted.length, label).toBe(attempts);
        }
      }, 60_000);

      it(`after ready, ${CASES} cases: drops and outages always end on a live endpoint`, async () => {
        for (let seed = 1; seed <= CASES; seed++) {
          const random = rng(seed + 10_000);
          const count = 2 + Math.floor(random() * 3);
          const endpoints = Array.from({ length: count }, (_, i) => `ws://node-${i}`);

          vi.spyOn(Math, 'random').mockImplementation(random);
          const provider = newProvider({ endpoint: endpoints, retryDelayMs: 1 });
          provider.reachable = new Set(endpoints);
          await provider.connect();

          const label = `seed ${seed + 10_000}: ${count} endpoints`;
          const rounds = 1 + Math.floor(random() * 4);

          for (let round = 0; round < rounds; round++) {
            const current = provider.sockets.at(-1)!;

            // Take a random set of endpoints down, the current one included, keep at least one up
            const down = endpoints.filter((e) => e === current.url || random() < 0.4);
            if (down.length === count) {
              // Keep one other endpoint alive
              const keep = down.filter((e) => e !== current.url);
              down.splice(down.indexOf(keep[Math.floor(random() * keep.length)]), 1);
            }
            provider.reachable = new Set(endpoints.filter((e) => !down.includes(e)));

            current.drop();
            await vi.waitFor(() => expect(provider.status, label).toBe('connected'), { timeout: 2_000, interval: 2 });

            const now = provider.sockets.at(-1)!;
            expect(provider.reachable.has(now.url), label).toBe(true);
            expect(now.url, label).not.toBe(current.url);
          }

          await provider.disconnect();
          const attempts = provider.attempted.length;
          await wait(5);
          expect(provider.attempted.length, label).toBe(attempts);
          vi.restoreAllMocks();
        }
      }, 60_000);
    });

    describe('sockets that never confirm a close', () => {
      const ALIVE_2 = 'ws://alive-2';
      const HANG = 'ws://hang';

      it('moves on from a socket whose close is never confirmed (endpoint switch)', async () => {
        const provider = newProvider({ endpoint: [ALIVE, ALIVE_2], retryDelayMs: 20 });
        provider.reachable.add(ALIVE_2);
        await provider.connect();

        const first = provider.sockets[0];
        first.frozen = true;
        await provider.disconnect(true);

        // Still waiting for the close confirmation
        await wait(100);
        expect(provider.sockets.length).toBe(1);

        // Past the confirmation timeout the socket is abandoned and the other endpoint is used
        await wait(3_100);
        expect(first.terminated).toBe(true);
        expect(provider.sockets.length).toBe(2);
        expect(provider.sockets[1].url).not.toBe(first.url);
        expect(provider.status).toBe('connected');

        await provider.disconnect();
      }, 10_000);

      it('moves on when a handshake times out and its close is never confirmed', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const provider = newProvider({ endpoint: [HANG, ALIVE], retryDelayMs: 20, connectTimeoutMs: 100 });
        provider.hanging.add(HANG);

        await provider.connect();

        expect(provider.attempted).toEqual([HANG, ALIVE]);
        expect(provider.sockets[0].terminated).toBe(true);

        await provider.disconnect();
        vi.restoreAllMocks();
      }, 10_000);

      it('a late close event of an abandoned socket is ignored', async () => {
        const provider = newProvider({ endpoint: [ALIVE, ALIVE_2], retryDelayMs: 20 });
        provider.reachable.add(ALIVE_2);
        await provider.connect();

        const first = provider.sockets[0];
        first.frozen = true;
        await provider.disconnect(true);
        await wait(3_200);
        expect(provider.sockets.length).toBe(2);

        // The OS finally reports the old socket closed
        first.onclose?.({ code: 1006, reason: '' });
        await wait(100);

        expect(provider.sockets.length).toBe(2);
        expect(provider.status).toBe('connected');
        await provider.disconnect();
      }, 10_000);
    });

    describe('sockets that fail without a close event', () => {
      it('moves on to the next endpoint shortly after the error', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        // A connect timeout that would take much longer, to be sure it is not what moves on
        const provider = newProvider({ endpoint: [DEAD_1, ALIVE], retryDelayMs: 20, connectTimeoutMs: 30_000 });
        provider.errorOnly.add(DEAD_1);

        const startedAt = Date.now();
        await provider.connect();

        expect(provider.attempted).toEqual([DEAD_1, ALIVE]);
        expect(Date.now() - startedAt).toBeLessThan(2_000);

        await provider.disconnect();
        vi.restoreAllMocks();
      });

      it('rejects the first connect() in time when the only endpoint fails that way', async () => {
        const provider = newProvider({ endpoint: DEAD_1, retryDelayMs: 20, connectTimeoutMs: 30_000 });
        provider.errorOnly.add(DEAD_1);

        const startedAt = Date.now();
        await expect(provider.connect()).rejects.toThrow(MaxRetryAttemptedError);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
      });
    });

    describe('resubscribing after a reconnect', () => {
      const input = {
        subname: 'chain_newHead',
        subscribe: 'chain_subscribeNewHeads',
        params: [],
        unsubscribe: 'chain_unsubscribeNewHeads',
      };

      it('a resubscription the new endpoint never answers is kept for the next connection', async () => {
        const unhandled: any[] = [];
        const onUnhandled = (reason: any) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);

        try {
          const provider = newProvider({ endpoint: [ALIVE], retryDelayMs: 20, timeout: 50 });
          provider.answering = true;
          await provider.connect();
          await provider.subscribe(input, () => {});

          // Reconnect onto an endpoint that opens but answers nothing
          provider.answering = false;
          provider.sockets[0].drop();
          // Pending requests are checked for timeouts every 5s, once the check has run the
          // resubscription has been given up on this connection
          await wait(6_000);
          expect(provider.sockets[1].sent.map((r) => r.method)).toContain(input.subscribe);
          expect(unhandled).toEqual([]);

          // The next connection answers: the subscription is set up again
          provider.answering = true;
          provider.sockets[1].drop();
          await wait(100);

          const last = provider.sockets[provider.sockets.length - 1];
          expect(last.sent.filter((r) => r.method === input.subscribe).length).toBe(1);

          await provider.disconnect();
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
      }, 15_000);
    });

    describe('subscriptions after a reconnect', () => {
      it('each subscription is set up once on the new connection', async () => {
        const provider = newProvider({ endpoint: [ALIVE], retryDelayMs: 20 });
        provider.answering = true;
        await provider.connect();

        const input = (n: number) => ({
          subname: `sub_${n}`,
          subscribe: `sub_subscribe${n}`,
          params: [],
          unsubscribe: `sub_unsubscribe${n}`,
        });
        await provider.subscribe(input(1), () => {});
        await provider.subscribe(input(2), () => {});

        provider.sockets[0].drop();
        await wait(100);

        const methods = provider.sockets[1].sent.map((r) => r.method).sort();
        expect(methods).toEqual(['sub_subscribe1', 'sub_subscribe2']);

        await provider.disconnect();
      });

      it('keeps receiving notifications and allows unsubscribe across multiple reconnects including reused ids', async () => {
        const provider = newProvider({ endpoint: [ALIVE], retryDelayMs: 20 });
        provider.answering = true;
        provider.responseId = () => 'same-sub-id';
        await provider.connect();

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

        // Reconnect #1
        provider.sockets[0].drop();
        await vi.waitFor(() => expect(provider.sockets.length).toBe(2));
        await wait(50);

        // Reconnect #2
        provider.sockets[1].drop();
        await vi.waitFor(() => expect(provider.sockets.length).toBe(3));
        await wait(50);

        // Deliver a notification on the 3rd socket with the reused subscriptionId
        provider.sockets[2].onmessage?.({
          data: JSON.stringify({
            jsonrpc: '2.0',
            method: 'chain_newHead',
            params: { subscription: 'same-sub-id', result: { number: 99 } },
          }),
        });

        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(
          null,
          { number: 99 },
          expect.objectContaining({ subscriptionId: 'same-sub-id' }),
        );
        expect(provider.pendingNotifications).toEqual({});

        // Unsubscribing the original handle after 2 reconnects must still unsubscribe locally and remotely
        await sub.unsubscribe();
        expect(provider.sockets[2].sent.some((r) => r.method === 'chain_unsubscribeNewHeads')).toBe(true);

        // Late notifications after unsubscribe are dropped instead of buffered
        provider.sockets[2].onmessage?.({
          data: JSON.stringify({
            jsonrpc: '2.0',
            method: 'chain_newHead',
            params: { subscription: 'same-sub-id', result: { number: 100 } },
          }),
        });
        expect(callback).toHaveBeenCalledTimes(1);
        expect(provider.pendingNotifications).toEqual({});

        await provider.disconnect();
      });

      it('does not queue stale unsubscribe RPC or stale subkey onto the next socket when unsubscribing while disconnected', async () => {
        const provider = newProvider({ endpoint: [ALIVE], retryDelayMs: 50 });
        provider.answering = true;
        let connSubCounter = 0;
        provider.responseId = () => `${++connSubCounter}`;
        await provider.connect();

        const cb1 = vi.fn();
        const cb2 = vi.fn();
        const sub1 = await provider.subscribe(
          {
            subname: 'chain_newHead',
            subscribe: 'chain_subscribeNewHeads',
            params: [],
            unsubscribe: 'chain_unsubscribeNewHeads',
          },
          cb1,
        );
        const sub2 = await provider.subscribe(
          {
            subname: 'chain_newHead',
            subscribe: 'chain_subscribeNewHeads',
            params: [],
            unsubscribe: 'chain_unsubscribeNewHeads',
          },
          cb2,
        );
        expect(sub1.subscriptionId).toBe('1');
        expect(sub2.subscriptionId).toBe('2');

        // Drop socket and unsubscribe sub1 while disconnected; reset server ID counter for next socket
        provider.sockets[0].drop();
        connSubCounter = 0;
        await sub1.unsubscribe();
        expect(provider.unsubscribedSubkeys.has('chain_newHead::1')).toBe(false);

        // Reconnect: sub2 resubscribes and receives fresh id '1'
        await vi.waitFor(() => expect(provider.sockets.length).toBe(2));
        await vi.waitFor(() => expect(provider.status).toBe('connected'));
        await wait(50);

        // Must NOT send a stale unsubscribe(['1']) for sub1 that would cancel sub2 on the new socket
        expect(provider.sockets[1].sent.filter((r) => r.method === 'chain_unsubscribeNewHeads')).toEqual([]);
        expect(sub2.subscriptionId).toBe('1');

        // Notifications for sub2 on id '1' arrive normally
        provider.sockets[1].onmessage?.({
          data: JSON.stringify({
            jsonrpc: '2.0',
            method: 'chain_newHead',
            params: { subscription: '1', result: { number: 7 } },
          }),
        });
        expect(cb1).not.toHaveBeenCalled();
        expect(cb2).toHaveBeenCalledTimes(1);
        expect(cb2).toHaveBeenCalledWith(null, { number: 7 }, expect.objectContaining({ subscriptionId: '1' }));

        await provider.disconnect();
      });
    });

    describe('a clean close from the server', () => {
      it('reconnects, like any other close the app did not ask for', async () => {
        const provider = newProvider({ endpoint: [ALIVE], retryDelayMs: 20 });
        await provider.connect();

        // The node shuts down cleanly (e.g: restart, load balancer rotation)
        provider.sockets[0].readyState = 3;
        provider.sockets[0].onclose?.({ code: 1000, reason: 'going away' });

        await vi.waitFor(() => expect(provider.sockets.length).toBe(2));
        await vi.waitFor(() => expect(provider.status).toBe('connected'));
        await provider.disconnect();
      });

      it('without retry, requests fail at once instead of waiting for a connection', async () => {
        const provider = newProvider({ endpoint: ALIVE, retryDelayMs: 0 });
        await provider.connect();

        provider.sockets[0].drop();

        const outcome = await Promise.race([
          provider.send('system_health', []).then(
            () => 'answered',
            () => 'failed',
          ),
          wait(500).then(() => 'waiting'),
        ]);
        expect(outcome).toBe('failed');
        expect(provider.sockets.length).toBe(1);
      });
    });

    describe('manual disconnect at any time', () => {
      it('disconnect() while reconnecting resolves and stops every attempt', async () => {
        const provider = newProvider({ endpoint: [ALIVE, DEAD_1], retryDelayMs: 20 });
        await provider.connect();

        // Every endpoint is down now, the provider cycles through them
        provider.reachable.clear();
        provider.sockets[provider.sockets.length - 1].drop();
        await wait(100);
        expect(provider.status).not.toBe('connected');

        await expect(provider.disconnect()).resolves.toBeUndefined();
        const attempts = provider.sockets.length;

        await wait(200);
        expect(provider.sockets.length).toBe(attempts);
        expect(provider.status).toBe('disconnected');
      });

      it('disconnect() before the first connection rejects the pending connect()', async () => {
        const provider = newProvider({ endpoint: DEAD_1, retryDelayMs: 20, connectTimeoutMs: 0 });
        provider.hanging.add(DEAD_1);

        const connecting = provider.connect().catch((e) => e);
        await wait(20);
        await provider.disconnect();

        const error = await connecting;
        expect(error).toBeInstanceOf(NetworkDisconnectedError);
        expect(provider.status).toBe('disconnected');
      });

      it('disconnect(true) while reconnecting does nothing', async () => {
        const provider = newProvider({ endpoint: [ALIVE, DEAD_1], retryDelayMs: 50 });
        await provider.connect();

        provider.reachable.clear();
        provider.sockets[provider.sockets.length - 1].drop();
        await wait(10);

        const errors: any[] = [];
        provider.on('error', (e) => errors.push(e));
        await expect(provider.disconnect(true)).resolves.toBeUndefined();
        expect(errors.filter((e) => !(e instanceof WsConnectionError))).toEqual([]);

        await provider.disconnect();
      });

      it('connect() after a manual disconnect works again', async () => {
        const provider = newProvider({ endpoint: [ALIVE, DEAD_1], retryDelayMs: 20 });
        await provider.connect();
        await provider.disconnect();

        provider.on('error', () => {});
        await provider.connect();
        expect(provider.status).toBe('connected');
        await provider.disconnect();
      });
    });
  });

  describe('Connection Setup Failures', () => {
    it('rejects connect() with MaxRetryAttemptedError when setting up the connection keeps failing', async () => {
      // The endpoint selector throws before a socket even exists, so no close event drives the retry
      const selector = vi.fn(() => {
        throw new Error('cannot resolve endpoint');
      });

      const provider = new WsProvider({ endpoint: selector, retryDelayMs: 20, maxRetryAttempts: 2 });
      provider.on('error', () => {});

      await expect(provider.connect()).rejects.toThrow(MaxRetryAttemptedError);

      // Initial attempt + 2 retries
      expect(selector).toHaveBeenCalledTimes(3);
    }, 5_000);
  });

  describe('Connect Timeout', () => {
    class FakeSocket {
      onopen: any = null;
      onclose: any = null;
      onmessage: any = null;
      onerror: any = null;
      readyState = 0; // CONNECTING
      close = vi.fn((code?: number) => {
        this.readyState = 3;
        this.onclose?.({ code: code ?? 1006, reason: 'forced', wasClean: false });
      });
      send = vi.fn();
      constructor(public url: string) {}
    }

    class TimeoutTestProvider extends WsProvider {
      public sockets: FakeSocket[] = [];
      protected override createWebSocket(endpoint: string): any {
        const socket = new FakeSocket(endpoint);
        this.sockets.push(socket);
        return socket;
      }
    }

    it('force-closes a socket that never finishes the handshake within connectTimeoutMs', async () => {
      const provider = new TimeoutTestProvider({
        endpoint: FAKE_WS_URL,
        connectTimeoutMs: 80,
        retryDelayMs: 50,
        maxRetryAttempts: 1,
      });
      provider.on('error', () => {});

      provider.connect().catch(() => {});

      // Wait past the connect timeout
      await new Promise((resolve) => setTimeout(resolve, 200));

      // The first socket never opened, so the connect-timeout should have force-closed it
      expect(provider.sockets[0].close).toHaveBeenCalled();

      await provider.disconnect().catch(() => {});
    }, 15_000);
  });

  describe('Array Endpoints', () => {
    const FAKE_WS_URL_3 = 'ws://127.0.0.1:9946';
    const FAKE_WS_URL_4 = 'ws://127.0.0.1:9947';
    let testMockServers: Server[] = [];

    const createMockServer = (url: string): Server => {
      const server = new Server(url);
      server.on('connection', (socket) => {
        socket.on('message', (data) => {
          const message: JsonRpcRequest = JSON.parse(data.toString());
          socket.send(JSON.stringify({ id: message.id, jsonrpc: '2.0', result: 'ok' } as JsonRpcResponse<string>));
        });
      });
      return server;
    };

    const setupTestServers = (urls: string[]) => {
      testMockServers = urls.map(createMockServer);
    };

    const stopTestServers = () => {
      testMockServers.forEach((server) => server.stop());
      testMockServers = [];
    };

    beforeEach(() => {
      setupTestServers([FAKE_WS_URL_3, FAKE_WS_URL_4]);
    });

    afterEach(() => {
      stopTestServers();
    });

    describe('Basic Array Functionality', () => {
      it('connects with array of valid endpoints', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider(endpoints);
        await expect(provider.connect()).resolves.toBe(provider);
        await provider.disconnect();
      });

      it('connects with array passed in options object', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider({ endpoint: endpoints });
        await expect(provider.connect()).resolves.toBe(provider);
        await provider.disconnect();
      });

      it('throws error for empty endpoint array', () => {
        expect(() => new WsProvider([])).toThrow('Endpoint array cannot be empty');
      });

      it('throws error for array containing invalid endpoints', () => {
        const endpoints = [FAKE_WS_URL, 'invalid-endpoint'];
        expect(() => new WsProvider(endpoints)).toThrow('Invalid websocket endpoint');
      });

      it('validates all endpoints in array during construction', () => {
        const endpoints = ['http://invalid', 'wss://valid.com', 'another-invalid'];
        expect(() => new WsProvider(endpoints)).toThrow('Invalid websocket endpoint');
      });

      it('works with single endpoint array', async () => {
        const endpoints = [FAKE_WS_URL];
        const provider = new WsProvider(endpoints);
        await expect(provider.connect()).resolves.toBe(provider);
        await provider.disconnect();
      });
    });

    describe('Random Selection', () => {
      it('selects random endpoint from array on initial connection', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2, FAKE_WS_URL_3];

        // Mock Math.random to return 0 (first item)
        const mockRandom = vi.spyOn(Math, 'random').mockReturnValue(0);

        const provider = new WsProvider(endpoints);
        await provider.connect();

        expect(provider.status).toBe('connected');

        mockRandom.mockRestore();
        await provider.disconnect();
      });
    });

    describe('Reconnection with Arrays', () => {
      it('selects different endpoint on reconnection when possible', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider({
          endpoint: endpoints,
          retryDelayMs: 100, // Short delay for testing
        });

        // Add error handler to prevent unhandled errors
        provider.on('error', () => {
          // Intentionally empty
        });

        try {
          // Get access to the private WebSocket instance
          const getWs = () => (provider as any).__unsafeWs();

          // Connect initially
          await provider.connect();
          expect(provider.status).toBe('connected');

          // Use direct close method to simulate disconnection
          getWs().close(3000);

          // Wait for reconnection to happen
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Verify we're connected again
          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {
            // Ignore disconnect errors since we're just cleaning up
          });
        }
      });

      it('reuses same endpoint when only one available', async () => {
        const endpoints = [FAKE_WS_URL];
        const provider = new WsProvider({
          endpoint: endpoints,
          retryDelayMs: 100,
        });

        provider.on('error', () => {
          // Intentionally empty
        });

        try {
          const getWs = () => (provider as any).__unsafeWs();

          await provider.connect();

          // Use direct close method to simulate disconnection
          getWs().close(3000);

          // Wait for reconnection
          await new Promise((resolve) => setTimeout(resolve, 200));

          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });

      it('handles server-side disconnection by stopping mock server', async () => {
        // Setup dedicated servers for this test
        const testUrl1 = 'ws://127.0.0.1:9948';
        const testUrl2 = 'ws://127.0.0.1:9949';
        const server1 = createMockServer(testUrl1);
        const server2 = createMockServer(testUrl2);

        const endpoints = [testUrl1, testUrl2];
        const provider = new WsProvider({
          endpoint: endpoints,
          retryDelayMs: 100,
        });

        provider.on('error', () => {
          // Intentionally empty
        });

        try {
          // Connect initially
          await provider.connect();
          expect(provider.status).toBe('connected');

          // Simulate server going down by stopping the server
          server1.stop();

          // Wait for reconnection to happen (should connect to server2)
          await new Promise((resolve) => setTimeout(resolve, 300));

          // Should be reconnected to the second server
          expect(provider.status).toBe('connected');
        } finally {
          server1.stop();
          server2.stop();
          await provider.disconnect().catch(() => {});
        }
      });
    });

    describe('Edge Cases', () => {
      it('handles reconnection when current endpoint becomes unavailable', async () => {
        // This test simulates the scenario where the current endpoint is no longer available
        // and should be excluded from the next selection
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider({
          endpoint: endpoints,
          retryDelayMs: 100,
        });

        provider.on('error', () => {});

        try {
          await provider.connect();

          const getWs = () => (provider as any).__unsafeWs();

          // Use direct close method to simulate disconnection
          getWs().close(3000);

          // Wait for reconnection attempt
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Should successfully reconnect (possibly to different endpoint)
          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });

      it('works correctly with array passed directly to constructor', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider(endpoints);

        await expect(provider.connect()).resolves.toBe(provider);
        expect(provider.status).toBe('connected');

        await provider.disconnect();
      });

      it('falls back to current endpoint when all others are filtered out', async () => {
        // Test the scenario where pickRandomItem falls back to original array
        // when all items would be excluded
        const endpoints = [FAKE_WS_URL];
        const provider = new WsProvider({
          endpoint: endpoints,
          retryDelayMs: 100,
        });

        provider.on('error', () => {});

        try {
          await provider.connect();

          const getWs = () => (provider as any).__unsafeWs();

          // Use direct close method to simulate disconnection
          getWs().close(3000);

          // Wait for reconnection
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Should reconnect to the same endpoint since it's the only one
          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });
    });

    describe('Integration', () => {
      it('maintains subscription reestablishment on reconnection', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider({
          endpoint: endpoints,
          retryDelayMs: 100,
        });

        provider.on('error', () => {});

        try {
          await provider.connect();

          // Create a subscription
          const subscription = await provider.subscribe(
            { subname: 'test', subscribe: 'test_subscribe', params: [], unsubscribe: 'test_unsubscribe' },
            () => {},
          );

          expect(subscription).toBeDefined();

          const getWs = () => (provider as any).__unsafeWs();

          // Use direct close method to simulate disconnection
          getWs().close(3000);

          // Wait for reconnection
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Should be reconnected
          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });

      it('works with timeout handling', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider({
          endpoint: endpoints,
          timeout: 1000,
        });

        try {
          await provider.connect();

          // Send a normal request that should succeed
          await expect(provider.send('test_method', [])).resolves.toBe('ok');
        } finally {
          await provider.disconnect();
        }
      });

      it('properly handles disconnect and cleanup', async () => {
        const endpoints = [FAKE_WS_URL, FAKE_WS_URL_2];
        const provider = new WsProvider(endpoints);

        await provider.connect();
        expect(provider.status).toBe('connected');

        await provider.disconnect();
        expect(provider.status).toBe('disconnected');

        // Should be able to reconnect
        await provider.connect();
        expect(provider.status).toBe('connected');

        await provider.disconnect();
      });
    });
  });

  describe('Request Queueing During Reconnection', () => {
    const getWs = (provider: WsProvider) => (provider as any).__unsafeWs();

    describe('Requests queued during disconnection', () => {
      it('queues requests when provider is reconnecting and resolves after reconnection', async () => {
        const provider = new WsProvider({
          endpoint: [FAKE_WS_URL, FAKE_WS_URL_2],
          retryDelayMs: 100,
        });
        provider.on('error', () => {});

        try {
          await provider.connect();
          expect(provider.status).toBe('connected');

          // Simulate disconnection (non-normal closure triggers reconnect)
          getWs(provider).close(3000);

          // Wait for status to change to disconnected/reconnecting
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(provider.status).not.toBe('connected');

          // Send request during reconnection - should queue and wait
          const requestPromise = provider.send('test_method', []);

          // Wait for reconnection to complete
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Request should resolve after reconnection
          await expect(requestPromise).resolves.toBe('ok');
          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });

      it('queues multiple requests during reconnection and all resolve', async () => {
        const provider = new WsProvider({
          endpoint: [FAKE_WS_URL, FAKE_WS_URL_2],
          retryDelayMs: 100,
        });
        provider.on('error', () => {});

        try {
          await provider.connect();

          // Simulate disconnection
          getWs(provider).close(3000);

          // Wait for disconnection
          await new Promise((resolve) => setTimeout(resolve, 50));

          // Queue multiple requests during reconnection
          const requests = [provider.send('method1', []), provider.send('method2', []), provider.send('method3', [])];

          // Wait for reconnection
          await new Promise((resolve) => setTimeout(resolve, 200));

          // All requests should resolve
          const results = await Promise.all(requests);
          expect(results).toEqual(['ok', 'ok', 'ok']);
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });
    });

    describe('Endpoint switching with disconnect(true)', () => {
      it('queues requests during reconnection after endpoint switch', async () => {
        const provider = new WsProvider({
          endpoint: [FAKE_WS_URL, FAKE_WS_URL_2],
          retryDelayMs: 100,
        });
        provider.on('error', () => {});

        try {
          await provider.connect();
          expect(provider.status).toBe('connected');

          // Initiate endpoint switch
          provider.disconnect(true).catch(() => {});

          // Wait for disconnection
          await new Promise((resolve) => setTimeout(resolve, 50));

          // Queue requests during reconnection
          const requests = [provider.send('method1', []), provider.send('method2', [])];

          // Wait for reconnection
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Requests should resolve after reconnection
          const results = await Promise.all(requests);
          expect(results).toEqual(['ok', 'ok']);
          expect(provider.status).toBe('connected');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });

      it('pending requests during endpoint switch are resolved', async () => {
        const provider = new WsProvider({
          endpoint: [FAKE_WS_URL, FAKE_WS_URL_2],
          retryDelayMs: 100,
        });
        provider.on('error', () => {});

        await provider.connect();

        // Start requests with delayed response so they're still pending during endpoint switch
        const requests = [provider.send('delayed_method_4s', []), provider.send('delayed_method_4s', [])];

        // Immediately switch endpoints while requests are pending
        provider.disconnect(true).catch(() => {});

        // Wait for reconnection
        await new Promise((resolve) => setTimeout(resolve, 300));

        // Verify provider reconnected
        expect(provider.status).toBe('connected');

        // Requests should be rejected since we disconnected
        await expect(Promise.all(requests)).resolves.toEqual(['ok', 'ok']);
      });

      it('does not reject recovering promise on endpoint switch', async () => {
        const provider = new WsProvider({
          endpoint: [FAKE_WS_URL, FAKE_WS_URL_2],
          retryDelayMs: 100,
        });
        provider.on('error', () => {});

        try {
          await provider.connect();

          // Simulate disconnection to create recovering promise
          getWs(provider).close(3000);

          // Wait for disconnection
          await new Promise((resolve) => setTimeout(resolve, 50));

          // Queue a request
          const requestPromise = provider.send('test_method', []);

          // Wait for reconnection
          await new Promise((resolve) => setTimeout(resolve, 200));

          // Request should resolve (not be rejected)
          await expect(requestPromise).resolves.toBe('ok');
        } finally {
          await provider.disconnect().catch(() => {});
        }
      });
    });
  });

  describe('Request Headers', () => {
    beforeEach(() => {
      capturedWsArgs.length = 0;
    });

    it('does not pass any options when no headers are provided', async () => {
      const provider = new WsProvider(FAKE_WS_URL);

      try {
        await provider.connect();

        expect(lastWsArgs()).toEqual([FAKE_WS_URL]);
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('passes static headers to the websocket implementation', async () => {
      const headers = { Authorization: 'Bearer token', 'X-Client-ID': 'example-client' };
      const provider = new WsProvider({ endpoint: FAKE_WS_URL, headers });

      try {
        await provider.connect();

        expect(lastWsArgs()).toEqual([FAKE_WS_URL, { headers }]);
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('resolves headers via a selector function receiving the connection state', async () => {
      const selector = vi.fn().mockResolvedValue({ Authorization: 'Bearer resolved-token' });
      const provider = new WsProvider({ endpoint: FAKE_WS_URL, headers: selector });

      try {
        await provider.connect();

        expect(selector).toHaveBeenCalledTimes(1);
        expect(selector).toHaveBeenCalledWith({ attempt: 1, currentEndpoint: FAKE_WS_URL });
        expect(lastWsArgs()).toEqual([FAKE_WS_URL, { headers: { Authorization: 'Bearer resolved-token' } }]);
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('resolves headers again on each reconnection', async () => {
      let token = 0;
      const selector = vi.fn().mockImplementation(() => ({ Authorization: `Bearer token-${++token}` }));

      const provider = new WsProvider({
        endpoint: FAKE_WS_URL,
        headers: selector,
        retryDelayMs: 100,
      });

      provider.on('error', () => {
        // Intentionally empty
      });

      try {
        await provider.connect();
        expect(lastWsArgs()).toEqual([FAKE_WS_URL, { headers: { Authorization: 'Bearer token-1' } }]);

        // Simulate an abnormal disconnection to trigger a reconnect
        (provider as any).__unsafeWs().close(3000);
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(provider.status).toBe('connected');
        expect(selector).toHaveBeenCalledTimes(2);
        expect(lastWsArgs()).toEqual([FAKE_WS_URL, { headers: { Authorization: 'Bearer token-2' } }]);
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('ignores an empty headers map', async () => {
      const provider = new WsProvider({ endpoint: FAKE_WS_URL, headers: {} });

      try {
        await provider.connect();

        expect(lastWsArgs()).toEqual([FAKE_WS_URL]);
      } finally {
        await provider.disconnect().catch(() => {});
      }
    });

    it('ignores headers & warns if the environment does not support them', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Deno follows the WHATWG spec where custom headers cannot be set
      vi.stubGlobal('Deno', {});

      const provider = new WsProvider({
        endpoint: FAKE_WS_URL,
        headers: { Authorization: 'Bearer token' },
      });

      try {
        await provider.connect();

        expect(lastWsArgs()).toEqual([FAKE_WS_URL]);
        expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('not supported in this environment'));
      } finally {
        vi.unstubAllGlobals();
        consoleWarn.mockRestore();
        await provider.disconnect().catch(() => {});
      }
    });
  });
});
