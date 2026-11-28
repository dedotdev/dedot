import { WsProvider } from 'dedot';
import { describe, expect, it } from 'vitest';
import { FaultProxy } from '../FaultProxy.js';
import {
  CLIENT_KINDS,
  ClientKind,
  FAST,
  currentProxy,
  endpointsInOrder,
  expectNoLeftovers,
  makeProxies,
  newClient,
  probe,
  recordEvents,
  timed,
  waitUntil,
} from '../harness.js';

// Endpoints that accept connections and are still broken: the client cannot initialize there,
// chainHead stops and will not follow again, or blocks stop coming.

// Methods the clients need during initialization
const INIT_METHODS: Record<ClientKind, string[]> = {
  v2: ['chainHead_v1_follow'],
  legacy: ['state_getRuntimeVersion'],
};

const breakInit = (proxy: FaultProxy, kind: ClientKind) => INIT_METHODS[kind].forEach((m) => proxy.failMethods.add(m));

async function movesAwayFrom(client: any, proxies: FaultProxy[], from: FaultProxy, timeoutMs: number) {
  const ms = await waitUntil(
    () => proxies.some((p) => p !== from && p.activeConnections > 0),
    timeoutMs,
    `connection away from ${from.name}`,
  );
  expect(await probe(client)).toBeGreaterThan(0);
  return ms;
}

describe.each(CLIENT_KINDS)('broken endpoints (%s client)', (kind) => {
  it('first connect: initialization fails on the first endpoint, connects on the second', async () => {
    endpointsInOrder();
    const proxies = await makeProxies(['pass', 'pass']);
    const [a, b] = proxies;
    breakInit(a, kind);
    const provider = new WsProvider({ endpoint: [a.url, b.url], ...FAST });
    const events = recordEvents(provider);

    const r = await timed(() => newClient(kind, provider));
    events.print(`${kind} init fails on A: ${r.ms}ms`);

    expect(r.error).toBeUndefined();
    expect(b.activeConnections).toBe(1);
    expect(await probe(r.value!)).toBeGreaterThan(0);

    await r.value!.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('first connect: initialization fails everywhere, rejects with the error', async () => {
    const proxies = await makeProxies(['pass', 'pass']);
    proxies.forEach((p) => breakInit(p, kind));
    const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });

    const r = await timed(() => newClient(kind, provider));
    console.log(`[${kind}] init fails everywhere: rejected after ${r.ms}ms with ${r.error?.message}`);

    expect(r.error?.message).toContain('Injected failure');
    expect(r.ms).toBeLessThan(10_000);
    await expectNoLeftovers(proxies);
  });

  it('after ready: blocks stop coming, the watchdog moves the client away', async () => {
    const proxies = await makeProxies(['pass', 'pass']);
    const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });
    const client = await newClient(kind, provider, { stalingDetectionTimeout: 8_000 });
    const stuck = currentProxy(proxies)!;

    stuck.noBlocks = true;
    const ms = await movesAwayFrom(client, proxies, stuck, 30_000);
    console.log(`[${kind}] no blocks: moved away after ${ms}ms (watchdog 8s)`);

    // And blocks flow again on the new endpoint
    let fresh = false;
    const unsub = client.block.best(() => (fresh = true));
    await waitUntil(() => fresh, 30_000, 'a best block on the new endpoint');
    (unsub as any)?.();

    await client.disconnect();
    await expectNoLeftovers(proxies);
  }, 90_000);
});

describe('chainHead stop (v2 client)', () => {
  it('stop, and the endpoint follows again: stays and keeps working', async () => {
    const proxies = await makeProxies(['pass', 'pass']);
    const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });
    const client = await newClient('v2', provider);
    const current = currentProxy(proxies)!;

    expect(current.injectStop()).toBe(1);
    await waitUntil(() => (current.requests['chainHead_v1_follow'] ?? 0) >= 2, 10_000, 're-follow');

    expect(await probe(client)).toBeGreaterThan(0);
    expect(currentProxy(proxies)).toBe(current);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('stop, and the endpoint refuses to follow again: switches endpoint', async () => {
    const proxies = await makeProxies(['pass', 'pass']);
    const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });
    const events = recordEvents(provider);
    const client = await newClient('v2', provider);
    const current = currentProxy(proxies)!;

    current.failMethods.add('chainHead_v1_follow');
    current.injectStop();

    const ms = await movesAwayFrom(client, proxies, current, 30_000);
    events.print(`v2 stop + follow refused: moved away after ${ms}ms`);
    // 3 bounded re-follow attempts on the broken endpoint, then the switch
    expect(current.requests['chainHead_v1_follow']).toBe(1 + 3);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('a query sent right after the stop is answered', async () => {
    const proxies = await makeProxies(['pass', 'pass']);
    const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });
    const client = await newClient('v2', provider);
    const current = currentProxy(proxies)!;

    current.injectStop();
    expect(await probe(client)).toBeGreaterThan(0);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });
});
