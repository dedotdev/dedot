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
      };
      this.#links.add(link);

      const pending: [RawData, boolean][] = [];

      client.on('message', (data, isBinary) => {
        if (link.frozen || this.#mode === 'silent') return;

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
        }

        if (upstream.readyState === WebSocket.OPEN) {
          this.stats.toUpstream += 1;
          upstream.send(data, { binary: isBinary });
        } else {
          pending.push([data, isBinary]);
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
        }

        this.stats.toClient += 1;
        client.send(data, { binary: isBinary });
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
