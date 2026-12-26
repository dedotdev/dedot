import { $Header } from 'dedot/codecs';
import { blake2_256, u8aToHex } from 'dedot/utils';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

/**
 * How the proxy treats connections.
 *
 * - `pass`: forward everything to the upstream node.
 * - `refuse`: the port is closed, new connections get ECONNREFUSED (endpoint down).
 * - `blackhole`: TCP is accepted but the WebSocket handshake is never answered.
 * - `slow-handshake`: the handshake is answered after `handshakeDelayMs`.
 * - `silent`: the handshake completes, the socket stays healthy, but no JSON-RPC message is
 *   forwarded in either direction (a node that accepts connections and never answers).
 * - `freeze`: like a dead network path. Open connections stop reading and writing at the TCP
 *   level, so even a close frame gets no answer. New connections are blackholed.
 */
export type FaultMode = 'pass' | 'refuse' | 'blackhole' | 'slow-handshake' | 'silent' | 'freeze';

export interface FaultProxyOptions {
  upstream: string;
  name?: string;
  mode?: FaultMode;
  handshakeDelayMs?: number;
}

export interface InjectRuntimeUpgradeOptions {
  /** SpecVersion offset applied from the upgrade onward (defaults to current runtimeSpecBump + 1). */
  specBump?: number;
  /** Fail Legacy `state_getRuntimeVersion(atHash)` this many times with Unknown Block (#772). */
  failVersionChecks?: number;
  /** Fail `Metadata_metadata_versions` this many times (JSON-RPC error on Legacy, operationError on V2). */
  failMetadataChecks?: number;
  /** Inject a V2 chainHead `stop` event while `Metadata_metadata_versions` is in flight. */
  stopOnMetadata?: boolean;
  /** Reset the TCP socket when the client fetches `Metadata_metadata_versions`. */
  dropOnMetadata?: boolean;
  /** Artificial delay (ms) before forwarding `Metadata_metadata_versions`. */
  metadataDelayMs?: number;
}

export interface RuntimeUpgradeStats {
  injected: number;
  versionErrors: number;
  metadataErrors: number;
  metadataDrops: number;
  metadataStops: number;
}

interface Link {
  id: number;
  client: WebSocket;
  upstream: WebSocket;
  socket: Socket;
  frozen: boolean;
  // chainHead_v1_follow requests in flight (request id) and the subscriptions they opened
  followRequests: Set<string | number>;
  followSubscriptions: Set<string>;
  // Subscriptions ended by an injected stop: their later events are dropped
  stoppedSubscriptions: Set<string>;
  // state_getRuntimeVersion requests in flight so responses can carry runtimeSpecBump
  runtimeVersionRequests: Set<string | number>;
  // Legacy synthetic block hash (with injected 0x08 digest) -> real upstream block hash
  syntheticHashes: Map<string, string>;
  // Most recent valid runtime spec seen on a V2 chainHead follow stream
  lastRuntimeSpec?: Record<string, any>;
  // True once an armed runtime upgrade was injected onto this link
  upgradeInjected: boolean;
  // Block hashes on this V2 link that already carry (or descend from) the injected runtime
  upgradedBlockHashes: Set<string>;
}

// Notifications that carry new blocks
const BLOCK_NOTIFICATIONS = new Set(['chain_newHead', 'chain_finalizedHead', 'chain_allHead']);
const BLOCK_FOLLOW_EVENTS = new Set(['newBlock', 'bestBlockChanged', 'finalized']);

export interface FaultProxyStats {
  /** TCP connections accepted */
  tcpConnections: number;
  /** WebSocket upgrade requests received */
  upgrades: number;
  /** WebSocket handshakes completed with the client */
  handshakes: number;
  /** Messages forwarded client -> upstream */
  toUpstream: number;
  /** Messages forwarded upstream -> client */
  toClient: number;
}

/**
 * A WebSocket proxy in front of a real node that can misbehave on demand.
 *
 * Each proxy stands in for one RPC endpoint. Its URL stays the same for its whole life, also
 * across `refuse` periods, so a provider configured with it sees one stable endpoint.
 */
export class FaultProxy {
  readonly name: string;
  readonly upstream: string;
  handshakeDelayMs: number;

  readonly stats: FaultProxyStats = { tcpConnections: 0, upgrades: 0, handshakes: 0, toUpstream: 0, toClient: 0 };

  /** JSON-RPC methods answered with an error instead of being forwarded (an endpoint that misbehaves) */
  readonly failMethods = new Set<string>();

  /** Swallow every new-block notification, as from a node that stopped producing or importing blocks */
  noBlocks = false;

  /** Requests the client sent, by method, forwarded or not */
  readonly requests: Record<string, number> = {};

  /** Offset added to every runtime specVersion reported by this proxy (Legacy & V2) */
  runtimeSpecBump = 0;

  /** Counters for simulated runtime-upgrade injections and faults */
  readonly upgradeStats: RuntimeUpgradeStats = {
    injected: 0,
    versionErrors: 0,
    metadataErrors: 0,
    metadataDrops: 0,
    metadataStops: 0,
  };

  #upgradeArmed = false;
  #failVersionChecks = 0;
  #failMetadataChecks = 0;
  #stopOnMetadata = false;
  #dropOnMetadata = false;
  #metadataDelayMs = 0;
  #proxyOpSeq = 0;

  #mode: FaultMode;
  #server: http.Server;
  #wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  #port = 0;
  #listening = false;
  #nextId = 1;
  #links = new Set<Link>();
  #sockets = new Set<Socket>();

  constructor(options: FaultProxyOptions) {
    this.upstream = options.upstream;
    this.name = options.name ?? 'proxy';
    this.#mode = options.mode ?? 'pass';
    this.handshakeDelayMs = options.handshakeDelayMs ?? 5_000;

    this.#server = http.createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('WebSocket only');
    });

    this.#server.on('connection', (socket) => {
      this.stats.tcpConnections += 1;
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
      socket.on('error', () => {});
    });

    this.#server.on('upgrade', (req, socket, head) => this.#onUpgrade(req, socket as Socket, head));
  }

  get url(): string {
    return `ws://127.0.0.1:${this.#port}`;
  }

  get mode(): FaultMode {
    return this.#mode;
  }

  /** Client connections with a completed handshake that are still open */
  get activeConnections(): number {
    return this.#links.size;
  }

  /** TCP sockets still open, including ones stuck before the handshake */
  get openSockets(): number {
    return this.#sockets.size;
  }

  async start(): Promise<string> {
    if (this.#mode !== 'refuse') await this.#listen();
    else await this.#reservePort();

    return this.url;
  }

  /**
   * Change how the proxy behaves. Open connections are affected for `silent` and `freeze`.
   * Use `drop()` to also cut the connections that are already open.
   */
  async setMode(mode: FaultMode): Promise<void> {
    this.#mode = mode;

    if (mode === 'refuse') {
      this.#closeListener();
    } else {
      await this.#listen();
    }

    if (mode === 'freeze') {
      for (const link of this.#links) this.#freeze(link);
    }
  }

  /**
   * Cut open connections.
   *
   * - `'reset'` destroys the TCP sockets: the client sees an abnormal close (1006).
   * - a number sends a close frame with that code, as a server shutting down cleanly does.
   */
  drop(how: 'reset' | number = 'reset'): number {
    let dropped = 0;

    if (how === 'reset') {
      for (const socket of [...this.#sockets]) {
        socket.destroy();
        dropped += 1;
      }
    } else {
      for (const link of [...this.#links]) {
        link.client.close(how, 'fault proxy');
        dropped += 1;
      }
    }

    return dropped;
  }

  /**
   * Send a chainHead `stop` event for every open follow subscription, as a node does when it
   * cannot keep the subscription going. The real subscription is unfollowed upstream.
   */
  injectStop(): number {
    let stopped = 0;

    for (const link of this.#links) {
      for (const subscription of link.followSubscriptions) {
        link.followSubscriptions.delete(subscription);
        link.stoppedSubscriptions.add(subscription);

        link.client.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'chainHead_v1_followEvent',
            params: { subscription, result: { event: 'stop' } },
          }),
        );

        if (link.upstream.readyState === WebSocket.OPEN) {
          link.upstream.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: `proxy-${stopped}`,
              method: 'chainHead_v1_unfollow',
              params: [subscription],
            }),
          );
        }

        stopped += 1;
      }
    }

    return stopped;
  }

  /**
   * Arm a simulated runtime upgrade on the next block forwarded through this proxy.
   *
   * - Legacy: appends `0x08` (`RuntimeEnvironmentUpdated`) to the next `chain_newHead`'s
   *   `digest.logs`, maps its synthetic blake2 hash back to the real upstream hash, and bumps
   *   `specVersion` on subsequent `state_getRuntimeVersion` replies.
   * - V2: injects `newRuntime` (with bumped `specVersion`) into the next `chainHead_v1_followEvent`
   *   `newBlock`, and bumps `finalizedBlockRuntime.spec.specVersion` on later `initialized` events.
   */
  injectRuntimeUpgrade(opts: InjectRuntimeUpgradeOptions = {}): void {
    this.runtimeSpecBump = opts.specBump ?? this.runtimeSpecBump + 1;
    this.#upgradeArmed = true;
    this.#failVersionChecks = opts.failVersionChecks ?? 0;
    this.#failMetadataChecks = opts.failMetadataChecks ?? 0;
    this.#stopOnMetadata = opts.stopOnMetadata ?? false;
    this.#dropOnMetadata = opts.dropOnMetadata ?? false;
    this.#metadataDelayMs = opts.metadataDelayMs ?? 0;
  }

  /** Clear pending runtime-upgrade fault hooks without rolling back `runtimeSpecBump`. */
  clearRuntimeUpgradeFaults(): void {
    this.#upgradeArmed = false;
    this.#failVersionChecks = 0;
    this.#failMetadataChecks = 0;
    this.#stopOnMetadata = false;
    this.#dropOnMetadata = false;
    this.#metadataDelayMs = 0;
  }

  /** Kill the endpoint: refuse new connections and reset the open ones */
  async kill(): Promise<void> {
    await this.setMode('refuse');
    this.drop('reset');
  }

  async revive(): Promise<void> {
    await this.setMode('pass');
  }

  async stop(): Promise<void> {
    this.drop('reset');
    this.#closeListener();
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
  }

  #onUpgrade(req: http.IncomingMessage, socket: Socket, head: Buffer) {
    this.stats.upgrades += 1;

    switch (this.#mode) {
      case 'blackhole':
      case 'freeze':
        // Hold the socket, never answer
        return;
      case 'slow-handshake':
        setTimeout(() => {
          if (!socket.destroyed) this.#accept(req, socket, head);
        }, this.handshakeDelayMs);
        return;
      case 'refuse':
        // A connection accepted just before the listener closed
        socket.destroy();
        return;
      default:
        this.#accept(req, socket, head);
    }
  }

  #accept(req: http.IncomingMessage, socket: Socket, head: Buffer) {
    this.#wss.handleUpgrade(req, socket, head, (client) => {
      this.stats.handshakes += 1;

      const upstream = new WebSocket(this.upstream, { perMessageDeflate: false });
      const link: Link = {
        id: this.#nextId++,
        client,
        upstream,
        socket,
        frozen: false,
        followRequests: new Set(),
        followSubscriptions: new Set(),
        stoppedSubscriptions: new Set(),
        runtimeVersionRequests: new Set(),
        syntheticHashes: new Map(),
        upgradeInjected: false,
        upgradedBlockHashes: new Set(),
      };
      this.#links.add(link);

      const pending: [RawData, boolean][] = [];

      const forwardToUpstream = (payload: RawData | string, isBinary: boolean) => {
        if (link.frozen || this.#mode === 'silent') return;
        if (upstream.readyState === WebSocket.OPEN) {
          this.stats.toUpstream += 1;
          upstream.send(payload, { binary: isBinary });
        } else {
          pending.push([typeof payload === 'string' ? Buffer.from(payload) : payload, isBinary]);
        }
      };

      client.on('message', (data, isBinary) => {
        if (link.frozen || this.#mode === 'silent') return;

        let outbound: RawData | string = data;
        let outboundBinary = isBinary;
        let delayMs = 0;

        const message = parse(data);
        if (message?.method) {
          this.requests[message.method] = (this.requests[message.method] ?? 0) + 1;

          if (this.failMethods.has(message.method)) {
            client.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32000, message: `Injected failure for ${message.method}` },
              }),
            );
            return;
          }

          if (message.method === 'chainHead_v1_follow') link.followRequests.add(message.id);

          // Simulated Legacy upgrade fault: fail at-block state_getRuntimeVersion with Unknown Block (#772)
          if (
            message.method === 'state_getRuntimeVersion' &&
            Array.isArray(message.params) &&
            message.params.length > 0 &&
            message.params[0] &&
            this.#failVersionChecks > 0
          ) {
            this.#failVersionChecks -= 1;
            this.upgradeStats.versionErrors += 1;
            client.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: {
                  code: -32000,
                  message: 'Api called for an unknown Block: Header was not found in the database',
                },
              }),
            );
            return;
          }

          if (message.method === 'state_getRuntimeVersion') {
            link.runtimeVersionRequests.add(message.id);
          }

          // Simulated upgrade metadata faults (Legacy state_call at-block or V2 chainHead_v1_call on an upgraded link)
          const isLegacyUpgradeMeta =
            message.method === 'state_call' &&
            message.params?.[0] === 'Metadata_metadata_versions' &&
            Boolean(message.params?.[2]);
          const isV2UpgradeMeta =
            message.method === 'chainHead_v1_call' &&
            message.params?.[2] === 'Metadata_metadata_versions' &&
            link.upgradeInjected;

          if (isLegacyUpgradeMeta || isV2UpgradeMeta) {
            if (this.#dropOnMetadata) {
              this.#dropOnMetadata = false;
              this.upgradeStats.metadataDrops += 1;
              this.drop('reset');
              return;
            }

            if (isV2UpgradeMeta && this.#stopOnMetadata) {
              this.#stopOnMetadata = false;
              this.upgradeStats.metadataStops += 1;
              const opId = `proxy-stop-${++this.#proxyOpSeq}`;
              client.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: message.id,
                  result: { result: 'started', operationId: opId },
                }),
              );
              setTimeout(() => {
                if (client.readyState === WebSocket.OPEN) this.injectStop();
              }, 10);
              return;
            }

            if (this.#failMetadataChecks > 0) {
              this.#failMetadataChecks -= 1;
              this.upgradeStats.metadataErrors += 1;
              if (isLegacyUpgradeMeta) {
                client.send(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: -32000, message: 'Injected metadata error' },
                  }),
                );
              } else {
                const subscription = message.params[0];
                const opId = `proxy-err-${++this.#proxyOpSeq}`;
                client.send(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: message.id,
                    result: { result: 'started', operationId: opId },
                  }),
                );
                setTimeout(() => {
                  if (client.readyState === WebSocket.OPEN) {
                    client.send(
                      JSON.stringify({
                        jsonrpc: '2.0',
                        method: 'chainHead_v1_followEvent',
                        params: {
                          subscription,
                          result: { event: 'operationError', operationId: opId, error: 'Injected metadata error' },
                        },
                      }),
                    );
                  }
                }, 5);
              }
              return;
            }

            if (this.#metadataDelayMs > 0) {
              delayMs = this.#metadataDelayMs;
            }
          }

          // Remap synthetic Legacy upgrade block hash back to the real upstream hash
          if (link.syntheticHashes.size > 0 && Array.isArray(message.params)) {
            let remapped = false;
            const nextParams = message.params.map((p: unknown) => {
              if (typeof p === 'string' && link.syntheticHashes.has(p)) {
                remapped = true;
                return link.syntheticHashes.get(p);
              }
              return p;
            });
            if (remapped) {
              outbound = JSON.stringify({ ...message, params: nextParams });
              outboundBinary = false;
            }
          }
        }

        if (delayMs > 0) {
          setTimeout(() => forwardToUpstream(outbound, outboundBinary), delayMs);
        } else {
          forwardToUpstream(outbound, outboundBinary);
        }
      });

      upstream.on('open', () => {
        for (const [data, isBinary] of pending.splice(0)) {
          this.stats.toUpstream += 1;
          upstream.send(data, { binary: isBinary });
        }
      });

      upstream.on('message', (data, isBinary) => {
        if (link.frozen || this.#mode === 'silent') return;
        if (client.readyState !== WebSocket.OPEN) return;

        let outbound: RawData | string = data;
        let outboundBinary = isBinary;

        const message = parse(data);
        if (message) {
          // A response to the proxy's own unfollow
          if (typeof message.id === 'string' && message.id.startsWith('proxy-')) return;

          if (
            message.id !== undefined &&
            link.followRequests.delete(message.id) &&
            typeof message.result === 'string'
          ) {
            link.followSubscriptions.add(message.result);
          }

          if (
            message.id !== undefined &&
            link.runtimeVersionRequests.delete(message.id) &&
            this.runtimeSpecBump !== 0 &&
            message.result &&
            typeof message.result.specVersion === 'number'
          ) {
            message.result = { ...message.result, specVersion: message.result.specVersion + this.runtimeSpecBump };
            outbound = JSON.stringify(message);
            outboundBinary = false;
          }

          const subscription = message.params?.subscription;
          if (subscription && link.stoppedSubscriptions.has(subscription)) return;

          if (this.noBlocks) {
            if (BLOCK_NOTIFICATIONS.has(message.method)) return;
            if (
              message.method === 'chainHead_v1_followEvent' &&
              BLOCK_FOLLOW_EVENTS.has(message.params?.result?.event)
            ) {
              return;
            }
          }

          // Legacy: inject 0x08 (RuntimeEnvironmentUpdated) onto the next chain_newHead
          if (this.#upgradeArmed && message.method === 'chain_newHead' && message.params?.result?.digest) {
            const orig = message.params.result;
            const logs = Array.isArray(orig.digest.logs) ? [...orig.digest.logs, '0x08'] : ['0x08'];
            const patched = { ...orig, digest: { ...orig.digest, logs } };
            try {
              const realHash = u8aToHex(blake2_256($Header.tryEncode($Header.tryDecode(orig))));
              const syntheticHash = u8aToHex(blake2_256($Header.tryEncode($Header.tryDecode(patched))));
              link.syntheticHashes.set(syntheticHash, realHash);
              message.params = { ...message.params, result: patched };
              outbound = JSON.stringify(message);
              outboundBinary = false;
              this.#upgradeArmed = false;
              link.upgradeInjected = true;
              this.upgradeStats.injected += 1;
            } catch {
              // If header decoding ever fails, leave unmodified so the next block can be tried
            }
          }

          // V2: track runtime spec & apply bump on initialized / inject newRuntime on next newBlock
          if (message.method === 'chainHead_v1_followEvent' && message.params?.result) {
            const ev = message.params.result;
            if (
              ev.event === 'initialized' &&
              ev.finalizedBlockRuntime?.type === 'valid' &&
              ev.finalizedBlockRuntime.spec
            ) {
              link.lastRuntimeSpec = { ...ev.finalizedBlockRuntime.spec };
              if (this.runtimeSpecBump !== 0) {
                ev.finalizedBlockRuntime = {
                  ...ev.finalizedBlockRuntime,
                  spec: {
                    ...ev.finalizedBlockRuntime.spec,
                    specVersion: ev.finalizedBlockRuntime.spec.specVersion + this.runtimeSpecBump,
                  },
                };
                outbound = JSON.stringify(message);
                outboundBinary = false;
              }
            } else if (ev.event === 'newBlock') {
              if (ev.newRuntime?.type === 'valid' && ev.newRuntime.spec) {
                link.lastRuntimeSpec = { ...ev.newRuntime.spec };
              }
              const forkedFromPreUpgrade =
                link.upgradeInjected && this.runtimeSpecBump !== 0 && !link.upgradedBlockHashes.has(ev.parentBlockHash);

              if ((this.#upgradeArmed || forkedFromPreUpgrade) && link.lastRuntimeSpec) {
                if (this.#upgradeArmed) {
                  this.#upgradeArmed = false;
                  link.upgradeInjected = true;
                  link.upgradedBlockHashes.clear();
                  this.upgradeStats.injected += 1;
                }
                link.upgradedBlockHashes.add(ev.blockHash);
                ev.newRuntime = {
                  type: 'valid',
                  spec: {
                    ...link.lastRuntimeSpec,
                    specVersion: link.lastRuntimeSpec.specVersion + this.runtimeSpecBump,
                  },
                };
                outbound = JSON.stringify(message);
                outboundBinary = false;
              } else if (link.upgradeInjected && link.upgradedBlockHashes.has(ev.parentBlockHash)) {
                link.upgradedBlockHashes.add(ev.blockHash);
              }
            }
          }
        }

        this.stats.toClient += 1;
        client.send(outbound, { binary: outboundBinary });
      });

      // The upstream going away looks like a network failure to the client
      upstream.on('close', () => {
        if (!link.frozen && client.readyState === WebSocket.OPEN) client.terminate();
      });

      client.on('close', () => {
        this.#links.delete(link);
        upstream.terminate();
      });

      upstream.on('error', () => {});
      client.on('error', () => {});

      if (this.#mode === 'freeze') this.#freeze(link);
    });
  }

  #freeze(link: Link) {
    link.frozen = true;
    // Stop reading: the client's frames, close frames included, are never processed
    link.socket.pause();
    // Stop writing: nothing goes back, not even pings or a close reply
    link.socket.write = (() => true) as any;
  }

  async #reservePort() {
    // Find a free port to keep for the proxy's whole life, then close it again
    await this.#listen();
    this.#closeListener();
  }

  #listen(): Promise<void> {
    if (this.#listening) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      this.#server.once('error', onError);
      this.#server.listen(this.#port, '127.0.0.1', () => {
        this.#server.off('error', onError);
        this.#port = (this.#server.address() as AddressInfo).port;
        this.#listening = true;
        resolve();
      });
    });
  }

  #closeListener() {
    if (!this.#listening) return;

    this.#listening = false;
    // Stops accepting at once; open connections are left alone
    this.#server.close();
  }
}

function parse(data: RawData): any {
  try {
    return JSON.parse(data.toString());
  } catch {
    return undefined;
  }
}
