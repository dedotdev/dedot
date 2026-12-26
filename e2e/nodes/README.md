# e2e-nodes

### Download the node binaries

Download the both `ink-node` and `substrate-contract-node` to your local environment:

- [ink-node](https://github.com/use-ink/ink-node/releases/tag/v0.43.3)
- [substrate-contracts-node](https://github.com/paritytech/substrate-contracts-node/releases/tag/v0.42.0)

### Run both nodes at 2 different port

```shell
# cd to the download folder

# run ink-node at port 9955
./ink-node --dev --rpc-port=9955 --state-pruning=archive --blocks-pruning=archive &

# run substrate-contracts-node at port 9944
./substrate-contracts-node --dev --rpc-port=9944 &
```

### Run the tests

After getting both node running, we can run the e2e tests by running the following command:

```shell
yarn workspace e2e-nodes run e2e:test
```

### Real WASM runtime-upgrade test (optional locally, enabled in CI)

`src/tests/RuntimeUpgrade.test.ts` performs an on-chain WASM runtime upgrade (`v1026001` → `v1027001`) using
`polkadot-omni-node` + `coretime-westend` runtimes. It is automatically skipped unless `RUNTIME_UPGRADE_WASM_PATH` is
set.

```shell
# 1. Build a raw dev spec from v1026001 and set Sudo::Key to //Alice
./chain-spec-builder -c ./coretime-dev-spec.json create -s -t development -p 1005 -c westend-local \
  -r ./coretime-westend_runtime-v1026001.compact.compressed.wasm named-preset development
node -e '
  const fs = require("fs");
  const spec = JSON.parse(fs.readFileSync("./coretime-dev-spec.json", "utf8"));
  spec.genesis.raw.top["0x5c0d1176a568c1f92944340dbfed9e9c530ebca703c85910e7164cb7d1c9e47b"] =
    "0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
  fs.writeFileSync("./coretime-dev-spec.json", JSON.stringify(spec));
'

# 2. Boot the node on port 9966 with archive pruning
./polkadot-omni-node --dev --chain ./coretime-dev-spec.json --dev-block-time 1000 \
  --rpc-port=9966 --state-pruning=archive --blocks-pruning=archive \
  --rpc-max-request-size 32 --rpc-max-response-size 32 &

# 3. Run only the runtime-upgrade test (without needing ink-node / substrate-contracts-node)
SKIP_CONTRACT_NODES=1 \
RUNTIME_UPGRADE_ENDPOINT=ws://127.0.0.1:9966 \
RUNTIME_UPGRADE_WASM_PATH=/path/to/coretime-westend_runtime-v1027001.compact.compressed.wasm \
  yarn workspace e2e-nodes run e2e:test src/tests/RuntimeUpgrade.test.ts
```
