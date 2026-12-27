import { DedotClient, WsProvider } from 'dedot';
import { afterAll, beforeAll } from 'vitest';
import { devPairs } from './utils';

const CONTRACTS_NODE_ENDPOINT = 'ws://127.0.0.1:9944';
const INK_NODE_ENDPOINT = 'ws://127.0.0.1:9955';

beforeAll(async () => {
  if (process.env.SKIP_CONTRACT_NODES) return;

  console.log(`Connect to ${CONTRACTS_NODE_ENDPOINT}`);
  global.contractsClient = await DedotClient.legacy(new WsProvider(CONTRACTS_NODE_ENDPOINT));

  console.log(`Connect to ${INK_NODE_ENDPOINT}`);
  global.reviveClient = await DedotClient.new(new WsProvider(INK_NODE_ENDPOINT));

  const { alice, bob } = devPairs();

  await reviveClient.tx.revive
    .mapAccount() // --
    .signAndSend(alice)
    .untilFinalized();

  await reviveClient.tx.revive
    .mapAccount() // --
    .signAndSend(bob)
    .untilFinalized();
}, 120_000);

afterAll(async () => {
  if (process.env.SKIP_CONTRACT_NODES) return;

  await global.contractsClient.disconnect();
  console.log(`Disconnected from ${CONTRACTS_NODE_ENDPOINT}`);

  await global.reviveClient.disconnect();
  console.log(`Disconnected from ${INK_NODE_ENDPOINT}`);
});
