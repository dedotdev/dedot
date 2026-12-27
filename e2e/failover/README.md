# e2e-failover

Battle tests for endpoint failover. Each RPC endpoint the client sees is a `FaultProxy`
(`src/FaultProxy.ts`) in front of a real node, which can misbehave on demand:

| Mode             | Simulates                                                                               |
| ---------------- | --------------------------------------------------------------------------------------- |
| `pass`           | A healthy endpoint                                                                      |
| `refuse`         | Endpoint down (ECONNREFUSED)                                                            |
| `blackhole`      | TCP accepted, WebSocket handshake never answered                                        |
| `slow-handshake` | Handshake answered after `handshakeDelayMs`                                             |
| `silent`         | Connection healthy, JSON-RPC never answered                                             |
| `freeze`         | Network path dead: open connections stop reading and writing, a close is never answered |

`drop('reset')` cuts open connections abnormally (1006), `drop(1000)` closes them cleanly.
`kill()` and `revive()` take an endpoint down and up again.
On a working connection, `failMethods` answers chosen RPC methods with an error (an endpoint the
client cannot initialize on), `noBlocks` swallows every new-block notification, `injectStop()`
sends a chainHead `stop` event, and `injectRuntimeUpgrade()` synthesizes realistic runtime upgrade
boundaries (with optional transient metadata/version errors, TCP resets, `chainHead` stops, or
lagging peers) as exercised by `src/tests/5-runtime-upgrade.spec.ts`.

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

Found by these specs while battle-testing PR #750. "On main" means the same spec fails on `main` too.

|      | Finding                                                                                                                                                                             | Client | On main              | Status                                                                             |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -------------------- | ---------------------------------------------------------------------------------- |
| F-1  | Node's built-in `WebSocket` (Node 22+) keeps the TCP socket open after `close()` during the handshake (over 6 minutes), so every expired `connectTimeoutMs` leaves a socket behind. | both   | the timeout is new   | Node limitation, documented. `terminate()` is used where available (`ws` package). |
| F-2  | A query sent while reconnecting used the previous best block and failed with `Block hash ... is not pinned` on nodes without `archive_v1_*`.                                        | v2     | yes                  | Fixed: ChainHead holds operations until the new follow is initialized.             |
| F-3  | Supported RPC methods were read once. After switching to an endpoint without `archive_v1_*` the client still called them: `-32601: Method not found`.                               | v2     | likely               | Fixed: re-read on every reconnect.                                                 |
| F-4  | When the network path froze, `disconnect(true)` waited for a close that never came: the client stayed on the dead endpoint.                                                         | both   | yes                  | Fixed: the socket is abandoned after 3s without a close confirmation.              |
| F-5  | `client.disconnect()` while reconnecting hung (v2) or threw `Websocket connection does not exist` (legacy).                                                                         | both   | yes                  | Fixed.                                                                             |
| F-6  | A resubscription the new endpoint never answered was an unhandled rejection.                                                                                                        | both   | yes                  | Fixed, and kept for the next connection.                                           |
| F-7  | An endpoint that opens but never answers holds the first `connect()` for the 30s request timeout before moving on.                                                                  | both   | n/a                  | Open: shorten with `timeout`.                                                      |
| F-8  | A clean server close (1000) did not reconnect; queries then failed with `Websocket connection is not connected`.                                                                    | both   | yes                  | Fixed: only `disconnect()` stops the provider.                                     |
| F-9  | Every reconnect sent each subscription twice, leaving an orphan subscription on the node.                                                                                           | both   | yes, since #691      | Fixed.                                                                             |
| F-10 | When initialization failed on every endpoint, `connect()` rejected but the connection stayed open and nothing could close it after `DedotClient.new()` threw.                       | both   | yes                  | Fixed: a failed `connect()` disconnects.                                           |
| F-11 | v2: a query sent as a chainHead `stop` arrived failed with `Block hash ... is not pinned`: the new follow no longer pins the old best block.                                        | v2     | yes                  | Fixed: a query that names no block runs again on the new best block.               |
| F-12 | Node 22's built-in `WebSocket` reports a refused connection with an error and never fires `close`, so each dead endpoint cost `connectTimeoutMs` + 3s (33s by default).             | both   | the wait was forever | Fixed: a socket that errors before opening is handled as closed after 500ms.       |

## Chaos run

`src/tests/4-chaos.spec.ts` runs a client for `FAILOVER_CHAOS_MINUTES` against 3 endpoints under a
random fault schedule (`FAILOVER_CHAOS_SEED` replays one) while querying once a second, and reports
the success rate, the longest time without an answer, the reconnects and the heap.

```shell
FAILOVER_CHAOS_MINUTES=20 FAILOVER_UPSTREAMS="wss://rpc.polkadot.io,wss://polkadot-rpc.publicnode.com" \
  yarn workspace e2e-failover run e2e:test src/tests/4-chaos.spec.ts
```
