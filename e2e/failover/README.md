# e2e-failover

Battle tests for endpoint failover. Each RPC endpoint the client sees is a `FaultProxy`
(`src/FaultProxy.ts`) in front of a real node, which can misbehave on demand:

| Mode | Simulates |
|---|---|
| `pass` | A healthy endpoint |
| `refuse` | Endpoint down (ECONNREFUSED) |
| `blackhole` | TCP accepted, WebSocket handshake never answered |
| `slow-handshake` | Handshake answered after `handshakeDelayMs` |
| `silent` | Connection healthy, JSON-RPC never answered |
| `freeze` | Network path dead: open connections stop reading and writing, a close is never answered |

`drop('reset')` cuts open connections abnormally (1006), `drop(1000)` closes them cleanly.
`kill()` and `revive()` take an endpoint down and up again.

The specs check the client's behaviour, not the proxy's: `connect()` resolves or rejects in time
with the right error, queries and best blocks continue after a failure, nothing hangs, nothing is
left open after `disconnect()`, and no rejection goes unhandled.

## Run

Against local dev nodes (what CI uses), with a node on port 9944:

```shell
yarn workspace e2e-failover run e2e:test
```

Against public endpoints, one upstream per proxy, round-robin:

```shell
FAILOVER_UPSTREAMS="wss://rpc.polkadot.io,wss://polkadot-rpc.publicnode.com" \
  yarn workspace e2e-failover run e2e:test
```

`FAILOVER_CLIENTS=v2` or `FAILOVER_CLIENTS=legacy` runs one client kind only.

## Findings

Found by these specs. "Before #750" means the same spec fails on `main` too.

| | Finding | Client | Before #750 |
|---|---|---|---|
| F-1 | Node's built-in `WebSocket` keeps the TCP socket open (over 400s) after `close()` during the handshake, so every `connectTimeoutMs` expiry leaks a socket. | both | the timeout is new |
| F-2 | A query issued right after a reconnect uses the previous best block hash and fails with `Block hash ... is not pinned` on a node without `archive_v1_*`. | v2 | yes |
| F-3 | Supported RPC methods are read once, at the first init. After switching to an endpoint without `archive_v1_*`, the client still calls them: `-32601: Method not found`. | v2 | likely (same init code; not run on main) |
| F-4 | When the network path freezes, `disconnect(true)` waits for a close that never comes: the client stays on the dead endpoint (over 120s). | both | yes |
| F-5 | `client.disconnect()` while the provider is reconnecting hangs (v2, over 180s) or throws `Websocket connection does not exist` (legacy). | both | yes |
| F-6 | A request that times out on a frozen connection is an unhandled rejection. | legacy | yes |
| F-7 | An endpoint that opens but never answers holds the first `connect()` for the 30s request timeout before moving on. | both | n/a |
| F-8 | A clean server close (1000) does not reconnect; queries then fail with `Websocket connection is not connected`. | both | yes |
