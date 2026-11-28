import { MaxRetryAttemptedError, WsProvider } from 'dedot';
import { describe, expect, it } from 'vitest';
import { FaultProxy } from '../FaultProxy.js';
import {
  CLIENT_KINDS,
  ClientKind,
  FAST,
  currentProxy,
  expectNoLeftovers,
  makeProxies,
  newClient,
  probe,
  recordEvents,
  settlesWithin,
  sleep,
  timed,
  waitUntil,
} from '../harness.js';

// Failures that hit a client that is already ready.
// Expected: the client moves to another endpoint and keeps working, without the app doing anything.

async function readyClient(kind: ClientKind, n = 2, providerOptions: Record<string, any> = {}, clientOptions = {}) {
  const proxies = await makeProxies(Array(n).fill('pass'));
  const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST, ...providerOptions });
  const events = recordEvents(provider);
  const client = await newClient(kind, provider, clientOptions);

  const blocks: { number: number; at: number }[] = [];
  client.block.best((block: any) => blocks.push({ number: block.number, at: Date.now() }));

  const current = currentProxy(proxies)!;
  expect(current).toBeDefined();

  return { proxies, provider, events, client, blocks, current };
}

const others = (list: FaultProxy[], one: FaultProxy) => list.filter((p) => p !== one);

/** Waits until the client holds a connection to a proxy other than `from` and answers queries */
async function recoversAwayFrom(client: any, proxies: FaultProxy[], from: FaultProxy, timeoutMs: number) {
  const ms = await waitUntil(
    () => {
      const now = proxies.find((p) => p.activeConnections > 0);
      return !!now && now !== from;
    },
    timeoutMs,
    `connection away from ${from.name}`,
  );
  expect(await probe(client)).toBeGreaterThan(0);
  return ms;
}

async function newBlocksAfter(blocks: { at: number }[], since: number, timeoutMs: number) {
  return waitUntil(() => blocks.some((b) => b.at > since), timeoutMs, 'a new best block after recovery');
}

describe.each(CLIENT_KINDS)('after ready (%s client)', (kind) => {
  it('connection reset: moves to the other endpoint, queries and best blocks continue', async () => {
    const { proxies, events, client, blocks, current } = await readyClient(kind);

    const cutAt = Date.now();
    current.drop('reset');

    const ms = await recoversAwayFrom(client, proxies, current, 20_000);
    const blockMs = await newBlocksAfter(blocks, cutAt, 30_000);
    events.print(`${kind} reset: back in ${ms}ms, new block ${blockMs}ms`);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('endpoint dies and flaps 6 times: always ends up on the live one', async () => {
    const { proxies, events, client, blocks } = await readyClient(kind);
    const timings: number[] = [];

    for (let i = 0; i < 6; i++) {
      const dead = currentProxy(proxies)!;
      for (const p of others(proxies, dead)) await p.revive();
      const cutAt = Date.now();
      await dead.kill();

      timings.push(await recoversAwayFrom(client, proxies, dead, 30_000));
      await newBlocksAfter(blocks, cutAt, 30_000);
    }

    events.print(`${kind} flapping, recoveries (ms): ${timings.join(', ')}`);
    expect(proxies.reduce((n, p) => n + p.activeConnections, 0)).toBe(1);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('a request issued while the endpoint is down is answered after recovery', async () => {
    const { proxies, client, current } = await readyClient(kind);

    await current.kill();
    const r = await settlesWithin(probe(client), 30_000, 'query during reconnect');

    expect(r.ok, `query failed: ${(r as any).error}`).toBe(true);
    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('a request in flight when the connection resets settles (does not hang)', async () => {
    const { proxies, client, current } = await readyClient(kind);

    // A large response, so the reset lands while it is still in flight
    const inFlight = client.rpc.state_getMetadata();
    await sleep(20);
    current.drop('reset');

    const r = await settlesWithin(inFlight, 40_000, 'in-flight request');
    console.log(`[${kind}] in-flight request across reset:`, r.ok ? 'resolved' : `rejected: ${r.error?.message}`);

    await recoversAwayFrom(client, proxies, current, 20_000);
    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('endpoint goes silent (answers nothing): the watchdog moves the client away', async () => {
    const { proxies, events, client, current } = await readyClient(kind, 2, {}, { stalingDetectionTimeout: 8_000 });

    await current.setMode('silent');
    const ms = await recoversAwayFrom(client, proxies, current, 40_000);
    events.print(`${kind} silent: moved away after ${ms}ms (watchdog 8s)`);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  }, 90_000);

  it('network path freezes (close never answered): the client still moves away', async () => {
    const { proxies, events, client, current } = await readyClient(kind, 2, {}, { stalingDetectionTimeout: 8_000 });

    await current.setMode('freeze');
    const ms = await recoversAwayFrom(client, proxies, current, 120_000);
    events.print(`${kind} freeze: moved away after ${ms}ms (watchdog 8s)`);

    await client.disconnect();
    await expectNoLeftovers(proxies, 3_000, { allowStuckHandshakes: true });
  }, 180_000);

  it('known gap: a clean server close (1000) does not reconnect', async () => {
    const { proxies, events, client, current } = await readyClient(kind);

    current.drop(1000);
    await sleep(5_000);
    events.print(`${kind} close 1000`);

    const reconnected = proxies.some((p) => p.activeConnections > 0);
    console.log(`[${kind}] after a 1000 close: reconnected=${reconnected}`);
    // Older than PR #750 and unchanged by it. Flip this when the behaviour is fixed.
    expect(reconnected).toBe(false);

    const r = await settlesWithin(probe(client), 40_000, 'query after a 1000 close');
    console.log(`[${kind}] query after a 1000 close:`, r.ok ? 'resolved' : `rejected: ${r.error?.message}`);

    await client.disconnect().catch(() => {});
    await expectNoLeftovers(proxies);
  }, 90_000);

  it('every endpoint dies with maxRetryAttempts: gives up with MaxRetryAttemptedError and stops', async () => {
    const { proxies, provider, events, client } = await readyClient(kind, 2, { maxRetryAttempts: 3 });
    const gaveUp = new Promise<any>((resolve) =>
      provider.on('error', (e: any) => e instanceof MaxRetryAttemptedError && resolve(e)),
    );

    for (const p of proxies) await p.kill();
    const r = await settlesWithin(gaveUp, 20_000, 'giving up');
    events.print(`${kind} all dead, maxRetryAttempts 3`);

    expect(r.ok).toBe(true);
    await client.disconnect().catch(() => {});
    await expectNoLeftovers(proxies);
  });

  it('disconnect() while reconnecting: stops trying at once', async () => {
    const { proxies, client } = await readyClient(kind);

    for (const p of proxies) await p.kill();
    await sleep(1_200); // the provider is now cycling through dead endpoints

    const r = await timed(() => client.disconnect());
    console.log(`[${kind}] disconnect() while reconnecting:`, r.error ? `threw ${r.error.message}` : `ok in ${r.ms}ms`);

    await expectNoLeftovers(proxies);
  });
});
