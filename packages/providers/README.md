# @dedot/providers

JSON-RPC Providers

## Custom request headers (`WsProvider`)

Custom HTTP headers can be sent along with the websocket opening handshake,
e.g: to authenticate with a private RPC endpoint or proxy.

```ts
import { WsProvider } from '@dedot/providers';

const provider = new WsProvider({
  endpoint: 'wss://private.rpc',
  headers: {
    Authorization: `Bearer ${process.env.API_TOKEN}`,
    'X-Client-ID': 'example-client',
  },
});
```

Headers can also be resolved on each connection attempt (including reconnects),
which is helpful to refresh short-lived tokens or to use different credentials per endpoint:

```ts
const provider = new WsProvider({
  endpoint: ['wss://private.rpc', 'wss://private-backup.rpc'],
  headers: async ({ attempt, currentEndpoint }) => ({
    Authorization: `Bearer ${await fetchToken(currentEndpoint)}`,
  }),
});
```

> [!NOTE]
> Custom headers are only supported in non-browser environments (Node.js, Bun).
> Browsers do not allow setting headers for the websocket opening handshake,
> the headers are ignored and a warning is logged in that case.

## Connection retries and failover (`WsProvider`)

`WsProvider` reconnects on its own when a connection fails or drops, and when it is given several endpoints it moves on to a different one, avoiding the ones that failed recently.

```ts
const provider = new WsProvider({
  endpoint: ['wss://rpc.polkadot.io', 'wss://rpc.ibp.network/polkadot'],
  retryDelayMs: 2500, // delay between attempts, a value <= 0 disables retrying
  connectTimeoutMs: 30_000, // give up on a handshake that does not complete, then try the next endpoint
});
```

How long it keeps trying depends on `maxRetryAttempts`:

- **Not set (default)**: the first connection tries each endpoint once. A single endpoint is tried once, an array is tried until every endpoint has failed, then `connect()` rejects with a `MaxRetryAttemptedError` whose `cause` is the last connection error. Once a connection has been established, reconnection is retried forever.
- **Set to a number**: at most that many retries, for the first connection and for reconnections alike.
- **Endpoint selector function**: the function decides what to try next, so without `maxRetryAttempts` it is retried forever.

Connection errors are emitted on the `error` event as `WsConnectionError`, with the endpoint in the message.

Other things to know:

- Any close the app did not ask for leads to a reconnect, a clean one from the server (code 1000) included. Only `disconnect()` stops the provider, and it can be called at any time, also while the provider is reconnecting.
- When the provider drops a connection by itself (endpoint switch, connect timeout) and the close is not confirmed within 3 seconds, as happens when the network path is gone, the socket is abandoned and the provider moves on.
- Requests sent while the provider reconnects wait for the new connection. With retrying disabled they fail at once.
- On Node.js 22 and later, the built-in `WebSocket` keeps the TCP socket of a handshake it gave up on open (over 6 minutes in our tests), and offers no way to close it. On older Node.js versions the `ws` package is used, which closes it at once.

