import { WsProvider } from 'dedot';
import { describe, expect, it } from 'vitest';
import { FaultProxy } from '../FaultProxy.js';
import { CLIENT_KINDS, expectNoLeftovers, makeProxies, newClient, probe, recordEvents, sleep } from '../harness.js';

// A long run under a random fault schedule, for leaks and slow drifts the short specs miss.
// Off by default: FAILOVER_CHAOS_MINUTES=20 turns it on. FAILOVER_CHAOS_SEED replays a schedule.

const MINUTES = Number(process.env.FAILOVER_CHAOS_MINUTES || 0);
const SEED = Number(process.env.FAILOVER_CHAOS_SEED || 42);

const rng = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
};

type Fault = { name: string; apply: (proxies: FaultProxy[], current?: FaultProxy) => Promise<void> | void };

const FAULTS: Fault[] = [
  { name: 'reset current', apply: (_, c) => void c?.drop('reset') },
  { name: 'clean close current', apply: (_, c) => void c?.drop(1000) },
  { name: 'kill current', apply: (_, c) => c?.kill() },
  { name: 'silent current', apply: (_, c) => c?.setMode('silent') },
  { name: 'freeze current', apply: (_, c) => c?.setMode('freeze') },
  { name: 'no blocks on current', apply: (_, c) => void (c && (c.noBlocks = true)) },
  { name: 'stop current', apply: (_, c) => void c?.injectStop() },
  {
    name: 'runtime upgrade with transient error',
    apply: (ps, c) => {
      if (!c) return;
      const nextBump = c.runtimeSpecBump + 1;
      for (const p of ps) p.runtimeSpecBump = nextBump;
      c.injectRuntimeUpgrade({ specBump: nextBump, failVersionChecks: 1, failMetadataChecks: 1 });
    },
  },
  {
    name: 'blackhole the others',
    apply: async (ps, c) => {
      for (const p of ps) if (p !== c) await p.setMode('blackhole');
    },
  },
];

async function healAll(proxies: FaultProxy[]) {
  for (const p of proxies) {
    p.noBlocks = false;
    p.failMethods.clear();
    p.clearRuntimeUpgradeFaults();
    if (p.mode !== 'pass') {
      // A frozen or silent link stays broken, cut it so the endpoint is usable again
      if (p.mode === 'freeze' || p.mode === 'silent') p.drop('reset');
      await p.revive();
    }
  }
}

describe.skipIf(!MINUTES).each(CLIENT_KINDS)('chaos (%s client)', (kind) => {
  it(
    `${MINUTES} minutes of random faults, seed ${SEED}`,
    async () => {
      const random = rng(SEED);
      const proxies = await makeProxies(['pass', 'pass', 'pass']);
      const provider = new WsProvider({
        endpoint: proxies.map((p) => p.url),
        retryDelayMs: 500,
        connectTimeoutMs: 5_000,
      });
      const events = recordEvents(provider);
      const client = await newClient(kind, provider, { stalingDetectionTimeout: 15_000 });

      const end = Date.now() + MINUTES * 60_000;
      const stats = { ok: 0, failed: 0, longestOutageMs: 0, faults: {} as Record<string, number> };
      const heap: number[] = [process.memoryUsage().heapUsed];

      // Query once a second. A query sent during an outage waits for the reconnection, so the
      // time between two answers is what the app experiences as the outage.
      let lastAnswer = Date.now();
      let running = true;
      const latencies: number[] = [];
      const prober = (async () => {
        while (running) {
          const sentAt = Date.now();
          try {
            await Promise.race([probe(client), sleep(60_000).then(() => Promise.reject(new Error('probe timeout')))]);
            stats.ok += 1;
            latencies.push(Date.now() - sentAt);
            stats.longestOutageMs = Math.max(stats.longestOutageMs, Date.now() - lastAnswer);
            lastAnswer = Date.now();
          } catch {
            stats.failed += 1;
          }
          await sleep(1_000);
        }
      })();

      while (Date.now() < end) {
        const current = proxies.find((p) => p.activeConnections > 0 && p.mode === 'pass');
        const usable = FAULTS.filter((f) => kind === 'v2' || f.name !== 'stop current');
        const fault = usable[Math.floor(random() * usable.length)];

        stats.faults[fault.name] = (stats.faults[fault.name] ?? 0) + 1;
        await fault.apply(proxies, current);

        // Let the fault play out, then heal everything and let the client settle
        await sleep(5_000 + random() * 20_000);
        await healAll(proxies);
        await sleep(5_000 + random() * 10_000);

        heap.push(process.memoryUsage().heapUsed);
      }

      running = false;
      await prober;

      // After the last heal the client must be fine
      expect(await probe(client)).toBeGreaterThan(0);

      const pct = (xs: number[], p: number) =>
        [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
      const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;
      console.log(
        `[chaos ${kind}] ${MINUTES}min seed ${SEED}\n` +
          `  queries ok ${stats.ok}, failed ${stats.failed} (${((stats.ok / (stats.ok + stats.failed)) * 100).toFixed(1)}% ok)\n` +
          `  longest time between two answers: ${stats.longestOutageMs}ms (1s apart when healthy)\n` +
          `  query latency: median ${pct(latencies, 0.5)}ms, p95 ${pct(latencies, 0.95)}ms, max ${pct(latencies, 1)}ms\n` +
          `  connections: ${events.count('connected')}, errors: ${events.count('error')}\n` +
          `  faults: ${JSON.stringify(stats.faults)}\n` +
          `  heap: start ${mb(heap[0])}, end ${mb(heap.at(-1)!)}, max ${mb(Math.max(...heap))}`,
      );

      // Every fault in the schedule is survivable: the client is never gone for long
      expect(stats.longestOutageMs).toBeLessThan(60_000);

      await client.disconnect();
      // Handshakes Node gave up on stay open (finding F-1), anything else must be closed
      await expectNoLeftovers(proxies, 3_000, { allowStuckHandshakes: true });
    },
    (MINUTES + 5) * 60_000,
  );
});
