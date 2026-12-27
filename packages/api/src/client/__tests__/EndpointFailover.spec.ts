import { $Header, type Header, type RuntimeVersion } from '@dedot/codecs';
import { westendMetadataV16 } from '@dedot/codecs/metadata/__tests__/shared.js';
import staticSubstrateV15 from '@dedot/codecs/metadata/__tests__/substrate-v15-hex.js';
import { MaxRetryAttemptedError, WsProvider, type WsProviderOptions } from '@dedot/providers';
import * as $ from '@dedot/shape';
import { blake2_256, deferred, type HexString, hexToU8a, u8aToHex } from '@dedot/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseSubstrateClient } from '../BaseSubstrateClient.js';
import { LegacyClient } from '../LegacyClient.js';
import { V2Client } from '../V2Client.js';

const NO_REPLY = Symbol('NO_REPLY');

class JsonRpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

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

  // Push an unsolicited JSON-RPC notification (e.g. chain_newHead or chainHead_v1_followEvent)
  push(payload: unknown) {
    if (this.readyState !== 1) return;
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(data: string) {
    const { id, method, params } = JSON.parse(data);

    setTimeout(async () => {
      if (this.readyState !== 1) return;

      try {
        const result = await this.respond(this.url, method, params, this);
        if (this.readyState !== 1 || result === NO_REPLY) return;

        this.onmessage?.({
          data: JSON.stringify({ jsonrpc: '2.0', id, result }),
        });
      } catch (err: any) {
        if (this.readyState !== 1) return;
        this.onmessage?.({
          data: JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: {
              code: err instanceof JsonRpcError ? err.code : -32000,
              message: err?.message ?? String(err),
            },
          }),
        });
      }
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

describe('Runtime upgrades over real WsProvider', () => {
  const GENESIS_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000' as HexString;
  const prefixedV15 = staticSubstrateV15;
  const prefixedV16 = u8aToHex($.Option($.uint8Array).tryEncode(hexToU8a(westendMetadataV16)));
  const V2_METHODS = [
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

  const makeWireRuntime = (specVersion: number): RuntimeVersion => ({
    specName: 'mock-spec',
    implName: 'mock-spec-impl',
    authoringVersion: 0,
    specVersion,
    implVersion: 0,
    apis: [
      ['0x37e397fc7c91f5e4', 2],
      ['0xdf6acb689907609b', 4],
    ],
    transactionVersion: 25,
    stateVersion: 0,
  });

  const makeV2Spec = (specVersion: number) => ({
    specName: 'mock-spec',
    implName: 'mock-spec-impl',
    specVersion,
    implVersion: 0,
    transactionVersion: 25,
    apis: { '0x37e397fc7c91f5e4': 2, '0xdf6acb689907609b': 4 },
  });

  const makeHeader = (number: number, runtimeUpgraded = false, parentHash = GENESIS_HASH, salt = 0) => {
    const stateRoot = `0x${salt.toString(16).padStart(64, '0')}` as HexString;
    const header: Header = {
      parentHash,
      number,
      stateRoot,
      extrinsicsRoot: GENESIS_HASH,
      digest: { logs: runtimeUpgraded ? [{ type: 'RuntimeEnvironmentUpdated' }] : [] },
    };
    const encoded = $Header.tryEncode(header);
    const hash = u8aToHex(blake2_256(encoded));
    const json = {
      parentHash,
      number: `0x${number.toString(16)}`,
      stateRoot,
      extrinsicsRoot: GENESIS_HASH,
      digest: { logs: runtimeUpgraded ? ['0x08'] : [] },
    };
    return { header, encodedHex: u8aToHex(encoded), hash, json };
  };

  interface LegacyPeerState {
    specVersion: number;
    useV16?: boolean;
    failRuntimeVersionFor?: Set<string>;
    holdMetadata?: boolean;
    onMetadataHeld?: () => void;
    metadataGate?: (params?: any[]) => Promise<void> | undefined;
    failMetadata?: boolean;
    headersByHash?: Map<string, ReturnType<typeof makeHeader>>;
    hashesByNumber?: Map<number, HexString>;
    subId?: string;
    activeSocket?: FakeSocket;
    runtimeVersionCalls: number;
    metadataCalls: number;
  }

  const createLegacyResponder = (peers: Record<string, LegacyPeerState>) => {
    let subSeq = 0;
    const respond: Responder = async (endpoint, method, params, socket) => {
      const peer = peers[endpoint];
      if (!peer) throw new JsonRpcError(-32000, `Unknown peer ${endpoint}`);

      switch (method) {
        case 'chain_getBlockHash': {
          const num = params?.[0] ?? 0;
          if (num === 0) return GENESIS_HASH;
          return peer.hashesByNumber?.get(num) ?? GENESIS_HASH;
        }
        case 'chain_getFinalizedHead':
          return GENESIS_HASH;
        case 'chain_getHeader': {
          const hash = params?.[0];
          const found = hash ? peer.headersByHash?.get(hash) : undefined;
          return found ? found.json : makeHeader(1).json;
        }
        case 'state_getRuntimeVersion': {
          peer.runtimeVersionCalls += 1;
          const atHash = params?.[0] as string | undefined;
          if (atHash && peer.failRuntimeVersionFor?.has(atHash)) {
            throw new JsonRpcError(-32000, 'Api called for an unknown Block: Header was not found in the database');
          }
          const headerRec = atHash ? peer.headersByHash?.get(atHash) : undefined;
          const spec = (headerRec as any)?.specVersion ?? peer.specVersion;
          return makeWireRuntime(spec);
        }
        case 'state_call': {
          const fn = params?.[0];
          if (fn === 'Metadata_metadata_versions') {
            return peer.useV16 ? '0x0410000000' : '0x040f000000';
          }
          if (fn === 'Metadata_metadata_at_version') {
            peer.metadataCalls += 1;
            if (peer.holdMetadata) {
              peer.onMetadataHeld?.();
              return NO_REPLY;
            }
            if (peer.metadataGate) {
              const gate = peer.metadataGate(params);
              if (gate) {
                peer.onMetadataHeld?.();
                await gate;
              }
            }
            if (peer.failMetadata) {
              throw new JsonRpcError(-32000, 'Metadata is not available');
            }
            return peer.useV16 ? prefixedV16 : prefixedV15;
          }
          return '0x';
        }
        case 'state_getMetadata':
          if (peer.failMetadata) {
            throw new JsonRpcError(-32000, 'Metadata is not available');
          }
          return peer.useV16 ? westendMetadataV16 : staticSubstrateV15;
        case 'chain_subscribeNewHeads': {
          subSeq += 1;
          const subId = `legacy-sub-${subSeq}`;
          peer.subId = subId;
          peer.activeSocket = socket;
          return subId;
        }
        case 'chain_unsubscribeNewHeads':
          return true;
        case 'system_health':
          return { peers: 1, isSyncing: false, shouldHavePeers: true };
        default:
          return null;
      }
    };

    const pushHead = (
      peer: LegacyPeerState,
      number: number,
      opts: { runtimeUpgraded?: boolean; parentHash?: HexString; salt?: number; specVersion?: number } = {},
    ) => {
      const rec = makeHeader(number, opts.runtimeUpgraded, opts.parentHash, opts.salt);
      (rec as any).specVersion = opts.specVersion;
      peer.headersByHash ??= new Map();
      peer.hashesByNumber ??= new Map();
      peer.headersByHash.set(rec.hash, rec);
      peer.hashesByNumber.set(number, rec.hash);
      peer.activeSocket?.push({
        jsonrpc: '2.0',
        method: 'chain_newHead',
        params: { subscription: peer.subId, result: rec.json },
      });
      return rec;
    };

    return { respond, pushHead };
  };

  interface V2PeerState {
    specVersion: number;
    useV16?: boolean;
    failMetadata?: boolean;
    holdMetadata?: boolean;
    stopOnMetadata?: boolean;
    onMetadataStarted?: () => void;
    subId?: string;
    activeSocket?: FakeSocket;
    headersByHash: Map<string, ReturnType<typeof makeHeader>>;
    finalizedHash: HexString;
    metadataCalls: number;
    followCalls: number;
  }

  const createV2Responder = (peers: Record<string, V2PeerState>) => {
    let subSeq = 0;
    let opSeq = 0;

    const pushFollowEvent = (socket: FakeSocket, subscription: string, result: unknown) => {
      socket.push({
        jsonrpc: '2.0',
        method: 'chainHead_v1_followEvent',
        params: { subscription, result },
      });
    };

    const respond: Responder = (endpoint, method, params, socket) => {
      const peer = peers[endpoint];
      if (!peer) throw new JsonRpcError(-32000, `Unknown peer ${endpoint}`);

      switch (method) {
        case 'rpc_methods':
          return { methods: V2_METHODS };
        case 'chainSpec_v1_genesisHash':
          return GENESIS_HASH;
        case 'chainHead_v1_follow': {
          subSeq += 1;
          peer.followCalls += 1;
          const subId = `v2-sub-${subSeq}`;
          peer.subId = subId;
          peer.activeSocket = socket;
          const initBlock = makeHeader(10, false, GENESIS_HASH, peer.specVersion);
          peer.headersByHash.set(initBlock.hash, initBlock);
          peer.finalizedHash = initBlock.hash;
          setTimeout(() => {
            pushFollowEvent(socket, subId, {
              event: 'initialized',
              finalizedBlockHashes: [initBlock.hash],
              finalizedBlockRuntime: { type: 'valid', spec: makeV2Spec(peer.specVersion) },
            });
          }, 5);
          return subId;
        }
        case 'chainHead_v1_unfollow':
        case 'chainHead_v1_unpin':
        case 'chainHead_v1_stopOperation':
          return null;
        case 'chainHead_v1_header': {
          const hash = params?.[1];
          return peer.headersByHash.get(hash)?.encodedHex ?? makeHeader(10).encodedHex;
        }
        case 'chainHead_v1_call': {
          const [subId, , fn] = params;
          opSeq += 1;
          const opId = `op-${opSeq}`;

          if (fn === 'Metadata_metadata_versions') {
            setTimeout(() => {
              pushFollowEvent(socket, subId, {
                event: 'operationCallDone',
                operationId: opId,
                output: peer.useV16 ? '0x0410000000' : '0x040f000000',
              });
            }, 5);
            return { result: 'started', operationId: opId };
          }

          if (fn === 'Metadata_metadata_at_version') {
            peer.metadataCalls += 1;
            // Notify after `{ result: 'started', operationId }` is delivered to ChainHead's `#handlers`
            if (peer.onMetadataStarted) {
              const notify = peer.onMetadataStarted;
              setTimeout(() => notify(), 5);
            }

            if (peer.stopOnMetadata) {
              peer.stopOnMetadata = false;
              setTimeout(() => {
                pushFollowEvent(socket, subId, { event: 'stop' });
              }, 5);
              return { result: 'started', operationId: opId };
            }

            if (peer.holdMetadata) {
              return { result: 'started', operationId: opId };
            }

            setTimeout(() => {
              if (peer.failMetadata) {
                pushFollowEvent(socket, subId, {
                  event: 'operationError',
                  operationId: opId,
                  error: 'Metadata is not available',
                });
              } else {
                pushFollowEvent(socket, subId, {
                  event: 'operationCallDone',
                  operationId: opId,
                  output: peer.useV16 ? prefixedV16 : prefixedV15,
                });
              }
            }, 5);
            return { result: 'started', operationId: opId };
          }

          setTimeout(() => {
            pushFollowEvent(socket, subId, { event: 'operationCallDone', operationId: opId, output: '0x' });
          }, 5);
          return { result: 'started', operationId: opId };
        }
        default:
          return null;
      }
    };

    const pushV2Block = (
      peer: V2PeerState,
      number: number,
      opts: { parentHash?: HexString; newSpecVersion?: number; best?: boolean; salt?: number } = {},
    ) => {
      const parentHash = opts.parentHash ?? peer.finalizedHash;
      const rec = makeHeader(number, opts.newSpecVersion !== undefined, parentHash, opts.salt ?? number);
      peer.headersByHash.set(rec.hash, rec);
      if (!peer.activeSocket || !peer.subId) return rec;

      pushFollowEvent(peer.activeSocket, peer.subId, {
        event: 'newBlock',
        blockHash: rec.hash,
        parentBlockHash: parentHash,
        newRuntime: opts.newSpecVersion !== undefined ? { type: 'valid', spec: makeV2Spec(opts.newSpecVersion) } : null,
      });

      if (opts.best !== false) {
        pushFollowEvent(peer.activeSocket, peer.subId, {
          event: 'bestBlockChanged',
          bestBlockHash: rec.hash,
        });
      }

      return rec;
    };

    return { respond, pushV2Block, pushFollowEvent };
  };

  let unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  const clientsToCleanup: Array<LegacyClient | V2Client> = [];

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled);
    for (const c of clientsToCleanup.splice(0)) {
      await c.disconnect().catch(() => {});
    }
    vi.restoreAllMocks();
    const reasons = unhandled.splice(0);
    expect(reasons).toEqual([]);
  });

  const trackUnhandled = () => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  };

  const trackClient = <T extends LegacyClient | V2Client>(c: T): T => {
    clientsToCleanup.push(c);
    return c;
  };

  const waitForLegacySub = (peer: LegacyPeerState) => vi.waitFor(() => expect(peer.subId).toBeDefined());

  it('LegacyClient: retries #772 Unknown Block over real WsProvider and upgrades to V16 on next block', async () => {
    trackUnhandled();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const peerA: LegacyPeerState = {
      specVersion: 1,
      useV16: false,
      failRuntimeVersionFor: new Set(),
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const { respond, pushHead } = createLegacyResponder({ [GOOD]: peerA });
    const provider = new FakeWsProvider({ endpoint: GOOD, retryDelayMs: 10 }, respond);
    const client = trackClient(await LegacyClient.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));
    await waitForLegacySub(peerA);

    expect(client.runtimeVersion.specVersion).toBe(1);
    expect(client.metadata.version).toBe('V15');

    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));

    // Upgrade block #100 lands, but state_getRuntimeVersion(hash100) fails with Unknown Block (#772)
    peerA.specVersion = 2;
    peerA.useV16 = true;
    const h100 = makeHeader(100, true);
    peerA.failRuntimeVersionFor!.add(h100.hash);
    pushHead(peerA, 100, { runtimeUpgraded: true });

    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1));
    expect(client.runtimeVersion.specVersion).toBe(1);

    // Block #101 has no digest; client retries and upgrades cleanly to v2 / V16
    pushHead(peerA, 101, { runtimeUpgraded: false });
    await vi.waitFor(() => expect(upgraded).toEqual([2]));
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');

    const callsAfterUpgrade = peerA.runtimeVersionCalls;
    pushHead(peerA, 102, { runtimeUpgraded: false });
    await new Promise((r) => setTimeout(r, 40));
    expect(peerA.runtimeVersionCalls).toBe(callsAfterUpgrade);
  }, 5_000);

  it('LegacyClient: mid-upgrade TCP reset fails over to Peer B (already on v2) and settles getRuntimeVersion', async () => {
    trackUnhandled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const metaHeld = deferred<void>();
    const peerA: LegacyPeerState = {
      specVersion: 1,
      useV16: false,
      holdMetadata: false,
      onMetadataHeld: () => metaHeld.resolve(),
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const peerB: LegacyPeerState = {
      specVersion: 2,
      useV16: true,
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const { respond, pushHead } = createLegacyResponder({ [BAD_1]: peerA, [GOOD]: peerB });
    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 10 }, respond);
    const client = trackClient(await LegacyClient.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));
    await waitForLegacySub(peerA);

    expect(client.runtimeVersion.specVersion).toBe(1);
    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));

    // Peer A emits upgrade block #100 and holds Metadata_metadata_at_version open
    peerA.specVersion = 2;
    peerA.useV16 = true;
    peerA.holdMetadata = true;
    pushHead(peerA, 100, { runtimeUpgraded: true });
    await metaHeld.promise;

    const pendingVersion = client.getRuntimeVersion();

    // Socket to Peer A drops mid-fetch; WsProvider fails over to Peer B (already at v2 / V16)
    peerA.activeSocket!.drop();

    const resolved = await pendingVersion;
    expect(resolved.specVersion).toBe(2);
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');
    // Replayed metadata call completes applyRuntimeUpgrade() -> runtimeUpgraded still fires!
    await vi.waitFor(() => expect(upgraded).toEqual([2]));
  }, 5_000);

  it('V2Client: recovers cleanly when chainHead sends stop mid-upgrade metadata fetch', async () => {
    trackUnhandled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const metaStarted = deferred<void>();
    const peerA: V2PeerState = {
      specVersion: 1,
      useV16: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const { respond, pushV2Block } = createV2Responder({ [GOOD]: peerA });
    const provider = new FakeWsProvider({ endpoint: GOOD, retryDelayMs: 10 }, respond);
    const client = trackClient(await V2Client.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));

    expect(client.runtimeVersion.specVersion).toBe(1);
    expect(client.metadata.version).toBe('V15');

    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));

    // Next metadata fetch triggers an immediate chainHead `stop` event; after re-follow, node is on v2 / V16
    peerA.specVersion = 2;
    peerA.useV16 = true;
    peerA.stopOnMetadata = true;
    peerA.onMetadataStarted = () => metaStarted.resolve();

    pushV2Block(peerA, 11, { newSpecVersion: 2 });
    await metaStarted.promise;

    const pendingVersion = client.getRuntimeVersion();

    // Wait for ChainHead to re-follow after the `stop`, then push next best block on the new follow
    await vi.waitFor(() => expect(peerA.followCalls).toBeGreaterThanOrEqual(2));
    pushV2Block(peerA, 12, { parentHash: peerA.finalizedHash });

    const resolved = await pendingVersion;
    expect(resolved.specVersion).toBe(2);
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');
    await vi.waitFor(() => expect(upgraded).toEqual([2]));
  }, 5_000);

  it('V2Client: split-brain failover to lagging peer (v2 -> v1 -> v2) keeps metadata synced with connected peer', async () => {
    trackUnhandled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const peerA: V2PeerState = {
      specVersion: 1,
      useV16: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const peerB: V2PeerState = {
      specVersion: 1,
      useV16: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const { respond, pushV2Block } = createV2Responder({ [GOOD]: peerA, [BAD_1]: peerB });
    const provider = new FakeWsProvider({ endpoint: [GOOD, BAD_1], retryDelayMs: 10 }, respond);
    const client = trackClient(await V2Client.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));

    // Upgrade to v2 (V16) on Peer A while Peer B lags at v1 (V15)
    peerA.specVersion = 2;
    peerA.useV16 = true;
    const upgraded = new Promise<void>((r) => client.once('runtimeUpgraded', () => r()));
    pushV2Block(peerA, 11, { newSpecVersion: 2 });
    await upgraded;
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');

    // Drop Peer A -> WsProvider fails over to lagging Peer B (v1 / V15)
    const readyOnB = new Promise<void>((r) => client.once('ready', () => r()));
    peerA.activeSocket!.drop();
    await readyOnB;
    expect(client.runtimeVersion.specVersion).toBe(1);
    expect(client.metadata.version).toBe('V15');

    // Drop Peer B -> WsProvider fails back to Peer A (v2 / V16)
    const readyOnA = new Promise<void>((r) => client.once('ready', () => r()));
    peerB.activeSocket!.drop();
    await readyOnA;
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');
  }, 5_000);

  it('V2Client: fork/reorg away from a failing upgrade block and back to v2 on the winning fork', async () => {
    trackUnhandled();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const peerA: V2PeerState = {
      specVersion: 1,
      useV16: false,
      failMetadata: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const { respond, pushV2Block } = createV2Responder({ [GOOD]: peerA });
    const provider = new FakeWsProvider({ endpoint: GOOD, retryDelayMs: 10 }, respond);
    const client = trackClient(await V2Client.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));

    // Wait for initial metadata to settle (failMetadata only applies after initial connect)
    // Re-enable failure right before upgrade
    const initHash = peerA.finalizedHash;
    expect(client.runtimeVersion.specVersion).toBe(1);

    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));

    // Fork A (#11a) has newRuntime v2, but metadata fetch fails
    peerA.failMetadata = true;
    peerA.useV16 = true;
    pushV2Block(peerA, 11, { parentHash: initHash, newSpecVersion: 2, salt: 111 });
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1));
    expect(client.runtimeVersion.specVersion).toBe(1);
    expect(client.metadata.version).toBe('V15');

    // Best chain switches to Fork B (#11b) still running v1 -> releases waiting getRuntimeVersion as v1
    const forkB11 = pushV2Block(peerA, 11, { parentHash: initHash, salt: 222 });
    const vOnForkB = await client.getRuntimeVersion();
    expect(vOnForkB.specVersion).toBe(1);
    expect(upgraded).toEqual([]);

    // Fork B (#12b) enacts v2 cleanly now that metadata is available
    peerA.failMetadata = false;
    pushV2Block(peerA, 12, { parentHash: forkB11.hash, newSpecVersion: 2, salt: 333 });
    await vi.waitFor(() => expect(upgraded).toEqual([2]));
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');
  }, 5_000);

  it('LegacyClient: upgrade during disconnect + fillMissingBlocks gap backfill commits v2 without corruption', async () => {
    trackUnhandled();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const peerA: LegacyPeerState = {
      specVersion: 1,
      useV16: false,
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const peerB: LegacyPeerState = {
      specVersion: 2,
      useV16: true,
      headersByHash: new Map(),
      hashesByNumber: new Map(),
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const { respond, pushHead } = createLegacyResponder({ [BAD_1]: peerA, [GOOD]: peerB });
    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 10 }, respond);
    const client = trackClient(await LegacyClient.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));
    await waitForLegacySub(peerA);

    // Establish last block #100 on Peer A (v1)
    const seenBlocks: number[] = [];
    client.block.best((b) => seenBlocks.push(b.number));
    pushHead(peerA, 100, { runtimeUpgraded: false, specVersion: 1 });
    await vi.waitFor(() => expect(seenBlocks).toContain(100));

    // Pre-populate missing upgrade block #101 (with 0x08 digest) on Peer B
    const b101 = makeHeader(101, true);
    (b101 as any).specVersion = 2;
    peerB.headersByHash!.set(b101.hash, b101);
    peerB.hashesByNumber!.set(101, b101.hash);

    // Drop Peer A -> reconnects to Peer B (already at v2 / V16)
    const readyOnB = new Promise<void>((r) => client.once('ready', () => r()));
    peerA.activeSocket!.drop();
    await readyOnB;
    await waitForLegacySub(peerB);
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');

    const metaCallsAfterReconnect = peerB.metadataCalls;
    // Block #102 arrives on Peer B -> LegacyBlockExplorer fills missing #101 (runtimeUpgraded: true) then #102
    pushHead(peerB, 102, { runtimeUpgraded: false, parentHash: b101.hash, specVersion: 2 });
    await vi.waitFor(() => expect(seenBlocks).toEqual([100, 101, 102]));
    await new Promise((r) => setTimeout(r, 30));

    // Already on v2 -> no redundant metadata fetch, state remains v2 / V16
    expect(peerB.metadataCalls).toBe(metaCallsAfterReconnect);
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');
  }, 5_000);

  it('LegacyClient: disconnect() while reconnecting mid-upgrade retry rejects getRuntimeVersion and leaves no sockets', async () => {
    trackUnhandled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const peerA: LegacyPeerState = {
      specVersion: 1,
      useV16: false,
      failMetadata: false,
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const { respond, pushHead } = createLegacyResponder({ [GOOD]: peerA });
    const provider = new FakeWsProvider({ endpoint: GOOD, retryDelayMs: 20 }, respond);
    const client = trackClient(await LegacyClient.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));
    await waitForLegacySub(peerA);

    // Trigger upgrade whose metadata fetch fails -> upgrade stays pending
    peerA.specVersion = 2;
    peerA.failMetadata = true;
    pushHead(peerA, 100, { runtimeUpgraded: true });
    await vi.waitFor(() => expect(peerA.metadataCalls).toBeGreaterThanOrEqual(2));

    const pendingVersion = client.getRuntimeVersion();
    // All endpoints go down; socket drops so provider enters reconnecting loop
    provider.down = true;
    peerA.activeSocket!.drop();
    await vi.waitFor(() => expect(provider.status).not.toBe('connected'));

    const outcome = await Promise.race([
      client.disconnect().then(() => 'disconnected'),
      new Promise((r) => setTimeout(() => r('hung'), 1_000)),
    ]);
    expect(outcome).toBe('disconnected');
    await expect(pendingVersion).rejects.toThrow(/connect/);
    expect(provider.status).toBe('disconnected');

    const socketCount = provider.sockets.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(provider.sockets.length).toBe(socketCount);
  }, 5_000);

  it('V2Client: mid-upgrade TCP reset fails over to Peer B (already on v2) without hanging or corrupting state', async () => {
    trackUnhandled();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const metaHeld = deferred<void>();
    const peerA: V2PeerState = {
      specVersion: 1,
      useV16: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const peerB: V2PeerState = {
      specVersion: 2,
      useV16: true,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const { respond, pushV2Block } = createV2Responder({ [BAD_1]: peerA, [GOOD]: peerB });
    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 10 }, respond);
    const client = trackClient(await V2Client.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));

    expect(client.runtimeVersion.specVersion).toBe(1);
    expect(client.metadata.version).toBe('V15');

    // Peer A emits upgrade to v2 and holds Metadata_metadata_at_version open
    peerA.specVersion = 2;
    peerA.useV16 = true;
    peerA.holdMetadata = true;
    peerA.onMetadataStarted = () => metaHeld.resolve();

    pushV2Block(peerA, 11, { newSpecVersion: 2 });
    await metaHeld.promise;

    const pendingVersion = client.getRuntimeVersion();
    const readyOnB = new Promise<void>((r) => client.once('ready', () => r()));

    // Socket to Peer A drops mid-fetch -> WsProvider fails over to Peer B (already on v2 / V16)
    peerA.activeSocket!.drop();
    await readyOnB;

    const resolved = await pendingVersion;
    expect(resolved.specVersion).toBe(2);
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');

    // Wait for the aborted Peer A upgrade check to unwind before pushing v3 on Peer B
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled());

    // Subsequent upgrade on Peer B must still work (proving subscribeRuntimeUpgrades did not wedge)
    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));
    peerB.specVersion = 3;
    pushV2Block(peerB, 12, { parentHash: peerB.finalizedHash, newSpecVersion: 3 });

    await vi.waitFor(() => expect(upgraded).toEqual([3]));
    expect(client.runtimeVersion.specVersion).toBe(3);
  }, 5_000);

  it('V2Client: mid-upgrade TCP reset to lagging v1 peer never corrupts metadata and upgrades once peer catches up', async () => {
    trackUnhandled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const metaHeld = deferred<void>();
    const peerA: V2PeerState = {
      specVersion: 1,
      useV16: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const peerB: V2PeerState = {
      specVersion: 1,
      useV16: false,
      headersByHash: new Map(),
      finalizedHash: GENESIS_HASH,
      metadataCalls: 0,
      followCalls: 0,
    };
    const { respond, pushV2Block } = createV2Responder({ [BAD_1]: peerA, [GOOD]: peerB });
    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 10 }, respond);
    const client = trackClient(await V2Client.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));

    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));

    // Peer A announces v2 and holds Metadata_metadata_at_version after `{ result: 'started', operationId }`
    peerA.specVersion = 2;
    peerA.useV16 = true;
    peerA.holdMetadata = true;
    peerA.onMetadataStarted = () => metaHeld.resolve();

    pushV2Block(peerA, 11, { newSpecVersion: 2 });
    await metaHeld.promise;

    const pendingVersion = client.getRuntimeVersion();
    const readyOnB = new Promise<void>((r) => client.once('ready', () => r()));

    // Drop Peer A -> fails over to lagging Peer B (still on v1 / V15)
    peerA.activeSocket!.drop();
    await readyOnB;

    // Must settle cleanly on v1 without mis-applying v1 metadata under v2
    const resolved = await pendingVersion;
    expect(resolved.specVersion).toBe(1);
    expect(client.runtimeVersion.specVersion).toBe(1);
    expect(client.metadata.version).toBe('V15');
    expect(upgraded).toEqual([]);

    // Once Peer B catches up and enacts v2, V2Client must still detect and commit v2 / V16
    peerB.specVersion = 2;
    peerB.useV16 = true;
    pushV2Block(peerB, 12, { parentHash: peerB.finalizedHash, newSpecVersion: 2 });

    await vi.waitFor(() => expect(upgraded).toEqual([2]));
    expect(client.runtimeVersion.specVersion).toBe(2);
    expect(client.metadata.version).toBe('V16');
  }, 5_000);

  it('LegacyClient: consecutive upgrades (v1 -> v2 -> v3) never clobber v3 when stalled v2 resolves late', async () => {
    trackUnhandled();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const v2Gate = deferred<void>();
    const v2MetaStarted = deferred<void>();
    const peerA: LegacyPeerState = {
      specVersion: 1,
      useV16: false,
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const peerB: LegacyPeerState = {
      specVersion: 3,
      useV16: true,
      runtimeVersionCalls: 0,
      metadataCalls: 0,
    };
    const { respond, pushHead } = createLegacyResponder({ [BAD_1]: peerA, [GOOD]: peerB });
    const provider = new FakeWsProvider({ endpoint: [BAD_1, GOOD], retryDelayMs: 10 }, respond);
    const client = trackClient(await LegacyClient.new({ provider, cacheMetadata: false, stalingDetectionTimeout: 0 }));
    await waitForLegacySub(peerA);

    const upgraded: number[] = [];
    client.on('runtimeUpgraded', (v) => upgraded.push(v.specVersion));

    // Peer A triggers v2 (still serving V15) and pauses inside metadata fetch at block #100;
    // Peer B also holds the replayed block-#100 metadata fetch on v2Gate while answering its own v3 init immediately.
    peerA.specVersion = 2;
    peerA.useV16 = false;
    peerA.onMetadataHeld = () => v2MetaStarted.resolve();
    const h100 = makeHeader(100, true);
    const gateForBlock100 = (params?: any[]) => (params?.[2] === h100.hash ? v2Gate.promise : undefined);
    peerA.metadataGate = gateForBlock100;
    peerB.metadataGate = gateForBlock100;
    pushHead(peerA, 100, { runtimeUpgraded: true });
    await v2MetaStarted.promise;

    // Connection fails over to Peer B which is already at v3 (V16)
    const readyOnB = new Promise<void>((r) => client.once('ready', () => r()));
    peerA.activeSocket!.drop();
    await readyOnB;

    expect(client.runtimeVersion.specVersion).toBe(3);
    expect(client.metadata.version).toBe('V16');

    // Release stalled v2 metadata promise; it must NOT overwrite v3 or emit stale runtimeUpgraded(2)
    v2Gate.resolve();
    await new Promise((r) => setTimeout(r, 40));

    expect(client.runtimeVersion.specVersion).toBe(3);
    expect(client.metadata.version).toBe('V16');
    expect(upgraded).toEqual([]);
  }, 5_000);
});
