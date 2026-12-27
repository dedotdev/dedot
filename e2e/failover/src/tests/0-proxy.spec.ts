import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { makeProxies, sleep } from '../harness.js';

// Checks the proxy itself, so a failing scenario later points at the client, not the harness

type Outcome = { opened: boolean; closeCode?: number; error?: string; reply?: boolean; ms: number };

function tryConnect(url: string, timeoutMs = 3_000, sendRequest = true): Promise<Outcome> {
  const start = Date.now();
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const outcome: Outcome = { opened: false, ms: 0 };
    const done = () => {
      outcome.ms = Date.now() - start;
      ws.terminate();
      resolve(outcome);
    };
    const timer = setTimeout(done, timeoutMs);
    ws.on('open', () => {
      outcome.opened = true;
      if (!sendRequest) return;
      ws.send(JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'system_name', params: [] }));
    });
    ws.on('message', () => {
      outcome.reply = true;
      clearTimeout(timer);
      done();
    });
    ws.on('error', (e: any) => (outcome.error = e.code || e.message));
    ws.on('close', (code) => {
      outcome.closeCode = code;
      clearTimeout(timer);
      done();
    });
  });
}

describe('FaultProxy', () => {
  it('pass forwards requests and replies', async () => {
    const [a] = await makeProxies(['pass']);
    const r = await tryConnect(a.url, 10_000);
    expect(r).toMatchObject({ opened: true, reply: true });
  });

  it('refuse closes the port', async () => {
    const [a] = await makeProxies(['refuse']);
    const r = await tryConnect(a.url);
    expect(r.opened).toBe(false);
    expect(r.error).toBe('ECONNREFUSED');
    expect(a.stats.tcpConnections).toBe(0);
  });

  it('refuse and revive keep the same URL', async () => {
    const [a] = await makeProxies(['pass']);
    const url = a.url;
    await a.setMode('refuse');
    expect((await tryConnect(url)).error).toBe('ECONNREFUSED');
    await a.revive();
    expect(a.url).toBe(url);
    expect(await tryConnect(url, 10_000)).toMatchObject({ opened: true, reply: true });
  });

  it('blackhole accepts TCP and never answers the handshake', async () => {
    const [a] = await makeProxies(['blackhole']);
    const r = await tryConnect(a.url, 1_500);
    expect(r.opened).toBe(false);
    expect(a.stats.upgrades).toBe(1);
    expect(a.stats.handshakes).toBe(0);
  });

  it('slow-handshake answers after the delay', async () => {
    const [a] = await makeProxies(['slow-handshake'], 1_000);
    const r = await tryConnect(a.url, 10_000, false);
    expect(r.opened).toBe(true);
    expect(r.ms).toBeGreaterThanOrEqual(1_000);
  });

  it('silent completes the handshake and never replies', async () => {
    const [a] = await makeProxies(['silent']);
    const r = await tryConnect(a.url, 2_000);
    expect(r.opened).toBe(true);
    expect(r.reply).toBeUndefined();
  });

  it('drop(reset) gives the client an abnormal close', async () => {
    const [a] = await makeProxies(['pass']);
    const ws = new WebSocket(a.url);
    await new Promise((r) => ws.on('open', r));
    const closed = new Promise<number>((r) => ws.on('close', r));
    await sleep(100);
    expect(a.drop('reset')).toBeGreaterThan(0);
    expect(await closed).toBe(1006);
  });

  it('drop(1000) closes cleanly with that code', async () => {
    const [a] = await makeProxies(['pass']);
    const ws = new WebSocket(a.url);
    await new Promise((r) => ws.on('open', r));
    const closed = new Promise<number>((r) => ws.on('close', r));
    await sleep(100);
    a.drop(1000);
    expect(await closed).toBe(1000);
  });

  it('freeze leaves a client close unanswered', async () => {
    const [a] = await makeProxies(['pass']);
    const ws = new WebSocket(a.url);
    await new Promise((r) => ws.on('open', r));
    await a.setMode('freeze');

    let closed = false;
    ws.on('close', () => (closed = true));
    ws.close(1000);
    await sleep(1_500);
    // The close handshake cannot finish, the socket is stuck in CLOSING
    expect(closed).toBe(false);
    expect(ws.readyState).toBe(WebSocket.CLOSING);
    ws.terminate();
  });

  it('runtimeSpecBump rewrites state_getRuntimeVersion specVersion', async () => {
    const [a] = await makeProxies(['pass']);
    const rpc = (ws: WebSocket, id: number, method: string, params: unknown[] = []) =>
      new Promise<any>((resolve, reject) => {
        const onMsg = (raw: any) => {
          const msg = JSON.parse(raw.toString());
          if (msg.id === id) {
            ws.off('message', onMsg);
            resolve(msg);
          }
        };
        ws.on('message', onMsg);
        ws.once('error', reject);
        ws.send(JSON.stringify({ id, jsonrpc: '2.0', method, params }));
      });

    const ws = new WebSocket(a.url);
    await new Promise((r) => ws.on('open', r));

    const before = await rpc(ws, 1, 'state_getRuntimeVersion');
    expect(typeof before.result?.specVersion).toBe('number');

    a.runtimeSpecBump = 5;
    const after = await rpc(ws, 2, 'state_getRuntimeVersion');
    expect(after.result?.specVersion).toBe(before.result.specVersion + 5);
    ws.terminate();
  });
});
