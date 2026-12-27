import { WsProvider } from 'dedot';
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
  settlesWithin,
  sleep,
  waitUntil,
} from '../harness.js';

// Runtime-upgrade scenarios injected over real WebSockets (Node 18 ws & Node 22 built-in WebSocket)
// against real Substrate nodes via FaultProxy.

async function readyClient(kind: ClientKind, n = 2, clientOptions: Record<string, any> = {}) {
  const proxies = await makeProxies(Array(n).fill('pass'));
  const provider = new WsProvider({ endpoint: proxies.map((p) => p.url), ...FAST });
  const client = await newClient(kind, provider, { cacheMetadata: false, ...clientOptions });
  const current = currentProxy(proxies)!;
  expect(current).toBeDefined();
  return { proxies, provider, client, current };
}

const others = (list: FaultProxy[], one: FaultProxy) => list.filter((p) => p !== one);

describe.each(CLIENT_KINDS)('runtime upgrades (%s client)', (kind) => {
  it('retries after a transient upgrade failure (#772) while live app queries keep settling', async () => {
    const { proxies, client, current } = await readyClient(kind, 1);
    const initialSpec = client.runtimeVersion.specVersion;

    const upgradedSpecs: number[] = [];
    client.on('runtimeUpgraded', (v: any) => upgradedSpecs.push(v.specVersion));

    // Concurrent app traffic runs continuously during the failing + retrying upgrade
    let querying = true;
    let queryOk = 0;
    const trafficErrors: unknown[] = [];
    const traffic = (async () => {
      while (querying) {
        try {
          const blockNum = await probe(client);
          expect(blockNum).toBeGreaterThan(0);
          queryOk += 1;
        } catch (err) {
          trafficErrors.push(err);
        }
        await sleep(500);
      }
    })();

    // Inject upgrade with 1 transient check failure (Unknown Block on Legacy, operationError on V2)
    current.injectRuntimeUpgrade({
      specBump: 1,
      failVersionChecks: kind === 'legacy' ? 1 : 0,
      failMetadataChecks: kind === 'v2' ? 1 : 0,
    });

    try {
      await waitUntil(() => upgradedSpecs.includes(initialSpec + 1), 60_000, `${kind} runtimeUpgraded after retry`);
    } finally {
      querying = false;
      await traffic;
    }

    expect(trafficErrors).toEqual([]);

    expect(upgradedSpecs).toEqual([initialSpec + 1]);
    expect(client.runtimeVersion.specVersion).toBe(initialSpec + 1);
    expect((await client.getRuntimeVersion()).specVersion).toBe(initialSpec + 1);
    expect(queryOk).toBeGreaterThan(0);
    if (kind === 'legacy') {
      expect(current.upgradeStats.versionErrors).toBe(1);
    } else {
      expect(current.upgradeStats.metadataErrors).toBe(1);
    }

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('TCP reset mid-upgrade fails over to peer already on v+1 and settles getRuntimeVersion', async () => {
    const { proxies, client, current } = await readyClient(kind, 2);
    const initialSpec = client.runtimeVersion.specVersion;
    const backup = others(proxies, current)[0];

    // Peer B is already on specVersion + 1; Peer A injects upgrade and drops TCP when metadata is fetched
    backup.runtimeSpecBump = 1;
    current.injectRuntimeUpgrade({ specBump: 1, dropOnMetadata: true });

    await waitUntil(() => current.upgradeStats.metadataDrops >= 1, 45_000, `${kind} mid-upgrade drop`);

    // Wait for failover to finish and assert client committed specVersion + 1 without hanging
    const versionResult = await settlesWithin(client.getRuntimeVersion(), 30_000, 'getRuntimeVersion across drop');
    expect(versionResult.ok).toBe(true);
    await waitUntil(
      () => client.runtimeVersion.specVersion === initialSpec + 1,
      30_000,
      `${kind} upgraded after failover`,
    );

    expect(client.runtimeVersion.specVersion).toBe(initialSpec + 1);
    expect(await probe(client)).toBeGreaterThan(0);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('split-brain failover to a lagging peer (v+1 -> v -> v+1) stays consistent and serves queries', async () => {
    const { proxies, client, current } = await readyClient(kind, 2);
    const initialSpec = client.runtimeVersion.specVersion;
    const lagging = others(proxies, current)[0];

    // Upgrade current proxy to v+1 while the backup stays at v (lagging peer)
    const upgraded = new Promise<void>((resolve) => client.once('runtimeUpgraded', () => resolve()));
    current.injectRuntimeUpgrade({ specBump: 1 });
    await settlesWithin(upgraded, 45_000, `${kind} upgrade on primary`);
    expect(client.runtimeVersion.specVersion).toBe(initialSpec + 1);

    // Kill primary -> client fails over to lagging peer at initialSpec
    await current.kill();
    await waitUntil(() => lagging.activeConnections > 0, 20_000, `${kind} connected to lagging peer`);
    await waitUntil(() => client.runtimeVersion.specVersion === initialSpec, 20_000, `${kind} synced to lagging spec`);
    expect(await probe(client)).toBeGreaterThan(0);

    // Revive primary (still at v+1) and kill lagging peer -> client moves back to v+1
    await current.revive();
    await lagging.kill();
    await waitUntil(() => current.activeConnections > 0, 20_000, `${kind} moved back to primary`);
    await waitUntil(() => client.runtimeVersion.specVersion === initialSpec + 1, 20_000, `${kind} back on v+1`);
    expect(await probe(client)).toBeGreaterThan(0);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('upgrade enacted while offline is picked up cleanly on reconnect', async () => {
    const { proxies, client, current } = await readyClient(kind, 2);
    const initialSpec = client.runtimeVersion.specVersion;
    const backup = others(proxies, current)[0];

    // Backup has upgraded while current goes down
    backup.runtimeSpecBump = 1;
    await current.kill();

    await waitUntil(() => backup.activeConnections > 0, 20_000, `${kind} reconnected to upgraded peer`);
    await waitUntil(
      () => client.runtimeVersion.specVersion === initialSpec + 1,
      20_000,
      `${kind} applied v+1 on reconnect`,
    );
    expect((await client.getRuntimeVersion()).specVersion).toBe(initialSpec + 1);
    expect(await probe(client)).toBeGreaterThan(0);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });

  it('disconnect() during a failing upgrade settles cleanly with no leftover sockets', async () => {
    const { proxies, client, current } = await readyClient(kind, 1);

    // Force upgrade metadata checks to keep failing so retry stays pending across blocks
    current.injectRuntimeUpgrade({ specBump: 1, failMetadataChecks: 5 });
    await waitUntil(() => current.upgradeStats.metadataErrors >= 1, 45_000, `${kind} first metadata failure`);

    const versionOutcomePromise = settlesWithin(
      client.getRuntimeVersion(),
      15_000,
      `${kind} pending getRuntimeVersion`,
    );
    const disconnected = await settlesWithin(client.disconnect(), 10_000, `${kind} disconnect mid-upgrade`);
    expect(disconnected.ok).toBe(true);

    const versionOutcome = await versionOutcomePromise;
    expect(versionOutcome.ok).toBe(false);

    await expectNoLeftovers(proxies);
  });
});

describe('runtime upgrade with chainHead stop (v2 client)', () => {
  it('recovers and completes upgrade when node sends stop mid-metadata fetch', async () => {
    const { proxies, client, current } = await readyClient('v2', 1);
    const initialSpec = client.runtimeVersion.specVersion;

    const upgradedSpecs: number[] = [];
    client.on('runtimeUpgraded', (v: any) => upgradedSpecs.push(v.specVersion));

    current.injectRuntimeUpgrade({ specBump: 1, stopOnMetadata: true });

    await waitUntil(() => current.upgradeStats.metadataStops >= 1, 45_000, 'v2 stop injected mid-metadata');
    await waitUntil(() => client.runtimeVersion.specVersion === initialSpec + 1, 60_000, 'v2 upgraded after stop');

    expect(upgradedSpecs).toEqual([initialSpec + 1]);
    expect((await client.getRuntimeVersion()).specVersion).toBe(initialSpec + 1);
    expect(await probe(client)).toBeGreaterThan(0);

    await client.disconnect();
    await expectNoLeftovers(proxies);
  });
});
