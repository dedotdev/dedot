import { MaxRetryAttemptedError, WsConnectionError, WsProvider } from 'dedot';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_KINDS,
  FAST,
  endpointsInOrder,
  expectNoLeftovers,
  makeProxies,
  newClient,
  probe,
  recordEvents,
  timed,
} from '../harness.js';

// The first connect(): a client that has never been ready.
// Expected (PR #750): try each endpoint once, resolve on the first one that works,
// reject with MaxRetryAttemptedError when none opens.

describe.each(CLIENT_KINDS)('first connect (%s client)', (kind) => {
  it('dead endpoint first, healthy second: connects to the healthy one (the reported bug)', async () => {
    endpointsInOrder();
    const proxies = await makeProxies(['refuse', 'pass']);
    const [a, b] = proxies;
    const provider = new WsProvider({ endpoint: [a.url, b.url], ...FAST });
    const events = recordEvents(provider);

    const r = await timed(() => newClient(kind, provider));
    events.print(`${kind} refuse,pass ${r.ms}ms`);

    expect(r.error).toBeUndefined();
    expect(events.count('error')).toBe(1); // A was tried and refused
    const client = r.value!;
    expect(b.activeConnections).toBe(1);
    expect(await probe(client)).toBeGreaterThan(0);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('single refused endpoint: rejects fast with MaxRetryAttemptedError', async () => {
    const proxies = await makeProxies(['refuse']);
    const provider = new WsProvider({ endpoint: proxies[0].url, ...FAST });

    const r = await timed(() => newClient(kind, provider));

    expect(r.error).toBeInstanceOf(MaxRetryAttemptedError);
    expect(r.error.cause).toBeInstanceOf(WsConnectionError);
    expect(r.ms).toBeLessThan(1_000);
    await expectNoLeftovers(proxies);
  });

  it('every endpoint refused: tries each once, then rejects', async () => {
    const proxies = await makeProxies(['refuse', 'refuse', 'refuse']);
    const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });
    const events = recordEvents(provider);

    const r = await timed(() => newClient(kind, provider));
    events.print(`${kind} 3x refuse ${r.ms}ms`);

    expect(r.error).toBeInstanceOf(MaxRetryAttemptedError);
    expect(r.error.message).toContain('tried 3 endpoint(s)');
    // 3 attempts, 2 retry delays between them
    expect(r.ms).toBeLessThan(3_000);
    await expectNoLeftovers(proxies);
  });

  it('handshake never answered, then healthy: times out and moves on', async () => {
    endpointsInOrder();
    const proxies = await makeProxies(['blackhole', 'pass']);
    const [a, b] = proxies;
    const provider = new WsProvider({ endpoint: [a.url, b.url], ...FAST });
    const events = recordEvents(provider);

    const r = await timed(() => newClient(kind, provider));
    events.print(`${kind} blackhole,pass ${r.ms}ms`);

    expect(r.error).toBeUndefined();
    expect(a.stats.upgrades).toBe(1);
    expect(a.stats.handshakes).toBe(0);
    expect(b.activeConnections).toBe(1);
    // connectTimeoutMs (2s) + retry delay + init
    expect(r.ms).toBeGreaterThanOrEqual(2_000);

    await r.value!.disconnect();
    await expectNoLeftovers(proxies, 3_000, { allowStuckHandshakes: true });
  });

  it('single endpoint, handshake never answered: rejects after connectTimeoutMs', async () => {
    const proxies = await makeProxies(['blackhole']);
    const provider = new WsProvider({ endpoint: proxies[0].url, ...FAST });

    const r = await timed(() => newClient(kind, provider));

    expect(r.error).toBeInstanceOf(MaxRetryAttemptedError);
    expect(r.ms).toBeGreaterThanOrEqual(2_000);
    expect(r.ms).toBeLessThan(5_000);
    await expectNoLeftovers(proxies, 3_000, { allowStuckHandshakes: true });
  });

  it('handshake slower than connectTimeoutMs, then healthy: moves on', async () => {
    endpointsInOrder();
    const proxies = await makeProxies(['slow-handshake', 'pass'], 4_000);
    const [a, b] = proxies;
    const provider = new WsProvider({ endpoint: [a.url, b.url], ...FAST });

    const r = await timed(() => newClient(kind, provider));

    expect(r.error).toBeUndefined();
    expect(a.stats.upgrades).toBe(1);
    expect(b.activeConnections).toBe(1);

    await r.value!.disconnect();
    await expectNoLeftovers(proxies, 3_000, { allowStuckHandshakes: true });
  });

  it('handshake slow but within connectTimeoutMs: still connects to it', async () => {
    const proxies = await makeProxies(['slow-handshake'], 1_000);
    const provider = new WsProvider({ endpoint: proxies[0].url, ...FAST });

    const r = await timed(() => newClient(kind, provider));

    expect(r.error).toBeUndefined();
    expect(proxies[0].activeConnections).toBe(1);

    await r.value!.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('endpoint opens but never answers, then healthy: does not hang', async () => {
    endpointsInOrder();
    const proxies = await makeProxies(['silent', 'pass']);
    const [a, b] = proxies;
    const provider = new WsProvider({ endpoint: [a.url, b.url], ...FAST });
    const events = recordEvents(provider);

    const r = await timed(() => newClient(kind, provider));
    events.print(`${kind} silent,pass ${r.ms}ms`);

    expect(r.error).toBeUndefined();
    expect(a.stats.handshakes).toBe(1);
    expect(b.activeConnections).toBe(1);

    await r.value!.disconnect();
    await expectNoLeftovers(proxies);
  }, 120_000);

  it('endpoint selector function: retried until it returns a working endpoint', async () => {
    const proxies = await makeProxies(['refuse', 'pass']);
    const [a, b] = proxies;
    const provider = new WsProvider({ endpoint: (info) => (info.attempt >= 3 ? b.url : a.url), ...FAST });

    const r = await timed(() => newClient(kind, provider));

    expect(r.error).toBeUndefined();
    expect(b.activeConnections).toBe(1);

    await r.value!.disconnect();
    await expectNoLeftovers(proxies);
  });
});
