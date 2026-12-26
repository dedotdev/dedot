import { DedotClient, WsProvider } from 'dedot';
import type { WsProviderOptions } from 'dedot';
import { vi } from 'vitest';
import { FaultProxy, FaultMode } from './FaultProxy.js';

/**
 * Real nodes behind the proxies. CI points this at local dev nodes, a local run can use public
 * endpoints. Proxies are assigned round-robin.
 */
export const UPSTREAMS = (process.env.FAILOVER_UPSTREAMS || 'ws://127.0.0.1:9944')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

export type ClientKind = 'v2' | 'legacy';
export const CLIENT_KINDS: ClientKind[] = (process.env.FAILOVER_CLIENTS || 'v2,legacy').split(',') as ClientKind[];

/** Fast settings so failures show up in seconds rather than minutes */
export const FAST: Partial<WsProviderOptions> = {
  retryDelayMs: 500,
  connectTimeoutMs: 2_000,
};

const proxies: FaultProxy[] = [];
const clients: DedotClient<any>[] = [];
const providers: WsProvider[] = [];

/** Disconnects whatever a test left behind, so a failed test cannot keep reconnecting into the next one */
export async function cleanUpClients() {
  for (const client of clients.splice(0)) {
    await Promise.race([client.disconnect().catch(() => {}), sleep(3_000)]);
  }
  for (const provider of providers.splice(0)) {
    if (provider.status !== 'disconnected') await Promise.race([provider.disconnect().catch(() => {}), sleep(3_000)]);
  }
}

export function track(provider: WsProvider) {
  providers.push(provider);
  return provider;
}

export async function makeProxies(modes: FaultMode[], handshakeDelayMs?: number): Promise<FaultProxy[]> {
  const made: FaultProxy[] = [];

  for (const [i, mode] of modes.entries()) {
    const proxy = new FaultProxy({
      upstream: UPSTREAMS[i % UPSTREAMS.length],
      name: String.fromCharCode(65 + i), // A, B, C...
      mode,
      handshakeDelayMs,
    });
    await proxy.start();
    made.push(proxy);
    proxies.push(proxy);
  }

  return made;
}

export async function stopAllProxies() {
  for (const proxy of proxies.splice(0)) await proxy.stop();
}

export async function newClient(
  kind: ClientKind,
  provider: WsProvider,
  extra: Record<string, any> = {},
): Promise<DedotClient<any>> {
  track(provider);
  const client = await DedotClient.new({ provider, rpcVersion: kind, ...extra } as any);
  clients.push(client);
  return client;
}

export interface ProviderEventLog {
  at: number;
  event: string;
  detail?: string;
}

/** Records provider events with their time since the recorder started */
export function recordEvents(provider: WsProvider) {
  const start = Date.now();
  const log: ProviderEventLog[] = [];

  for (const event of ['connected', 'disconnected', 'reconnecting', 'error'] as const) {
    provider.on(event, (arg?: any) => {
      log.push({ at: Date.now() - start, event, detail: arg instanceof Error ? `${arg.name}: ${arg.message}` : arg });
    });
  }

  return {
    log,
    count: (event: string) => log.filter((e) => e.event === event).length,
    print: (label: string) =>
      console.log(`[${label}]\n` + log.map((e) => `  +${e.at}ms ${e.event} ${e.detail ?? ''}`).join('\n')),
  };
}

/** The proxy the provider currently holds an open connection to */
export function currentProxy(list: FaultProxy[]): FaultProxy | undefined {
  const active = list.filter((p) => p.activeConnections > 0);
  if (active.length > 1) {
    throw new Error(
      `More than one open connection: ${active.map((p) => `${p.name}=${p.activeConnections}`).join(', ')}`,
    );
  }
  return active[0];
}

export async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return Date.now() - start;
    await sleep(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: any }> {
  const start = Date.now();
  try {
    const value = await fn();
    return { ms: Date.now() - start, value };
  } catch (error) {
    return { ms: Date.now() - start, error };
  }
}

/** Fails if `promise` does not settle in time; a request that never settles is a bug */
export async function settlesWithin<T>(promise: Promise<T>, ms: number, label: string) {
  let timer: any;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });

  try {
    return await Promise.race([
      promise.then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A simple query that every Substrate chain answers */
export async function probe(client: DedotClient<any>): Promise<number> {
  return Number(await client.query.system.number());
}

/** After the client is gone, nothing must be left open and nothing must reconnect */
export async function expectNoLeftovers(
  all: FaultProxy[],
  watchMs = 3_000,
  { allowStuckHandshakes = false, ignore = [] as FaultProxy[] } = {},
) {
  // A frozen proxy never sees the abandoned socket close: nothing can be checked there
  const list = all.filter((p) => !ignore.includes(p));
  // Node's built-in WebSocket keeps the TCP socket of a handshake it gave up on open
  // (finding F-1, see README). Those sockets never completed a handshake, so they can be
  // told apart from real leftovers with `activeConnections`.
  const settled = (p: FaultProxy) => (allowStuckHandshakes ? p.activeConnections === 0 : p.openSockets === 0);
  await waitUntil(() => list.every(settled), 5_000, 'all proxy sockets closed');

  // Check WebSocket upgrade attempts rather than raw TCP connects: when a CONNECTING handshake is
  // aborted on Node 22.24+ (undici 6.29.2+), undici's pool opens a 0-byte replacement idle TCP
  // socket ~2ms later without sending an upgrade request. Any real reconnect attempt sends an upgrade.
  const before = list.map((p) => p.stats.upgrades);
  await sleep(watchMs);
  const after = list.map((p) => p.stats.upgrades);

  if (after.some((n, i) => n !== before[i])) {
    throw new Error(`Connection attempts after disconnect(): ${before.join(',')} -> ${after.join(',')}`);
  }
}

/**
 * WsProvider picks a random endpoint among the candidates. Make it take them in array order,
 * so "bad endpoint first" really tries the bad one first. Restored after each test.
 */
export function endpointsInOrder() {
  vi.spyOn(Math, 'random').mockReturnValue(0);
}
