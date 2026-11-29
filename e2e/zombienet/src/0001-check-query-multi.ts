import { DedotClient, ISubstrateClient, WsProvider } from 'dedot';
import { assert } from 'dedot/utils';

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const CHARLIE = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';

export const run = async (nodeName: any, networkInfo: any) => {
  const { wsUri } = networkInfo.nodesByName[nodeName];

  try {
    // Test with V2Client (v2 API)
    console.log('Testing queryMulti with V2Client (v2 API)');
    await testWithV2Client(wsUri);

    // Test with LegacyClient
    console.log('Testing queryMulti with LegacyClient');
    await testWithLegacyClient(wsUri);

    console.log('All queryMulti tests passed!');
  } catch (e) {
    console.log(e);
    throw e;
  }
};

async function testWithV2Client(wsUri: string) {
  const client = await DedotClient.new(new WsProvider(wsUri));

  // Test one-time queries
  await testOneTimeQueries(client);

  // Test subscription-based queries
  await testSubscriptionQueries(client);

  await client.disconnect();
}

async function testWithLegacyClient(wsUri: string) {
  const client = await DedotClient.legacy(new WsProvider(wsUri));

  // Test one-time queries
  await testOneTimeQueries(client);

  // Test subscription-based queries
  await testSubscriptionQueries(client);

  await client.disconnect();
}

async function testOneTimeQueries(client: ISubstrateClient) {
  console.log('Testing one-time queryMulti...');

  // Execute queryMulti
  const multiResults = await client.queryMulti([
    { fn: client.query.system.account, args: [ALICE] },
    { fn: client.query.system.account, args: [BOB] },
  ]);

  // Execute individual queries for comparison
  const aliceAccount = await client.query.system.account(ALICE);
  const bobAccount = await client.query.system.account(BOB);

  // Verify results match individual queries
  assert(
    multiResults[0].data.free === aliceAccount.data.free,
    `queryMulti result for Alice doesn't match individual query`,
  );
  assert(
    multiResults[1].data.free === bobAccount.data.free,
    `queryMulti result for Bob doesn't match individual query`,
  );

  console.log('Alice balance:', multiResults[0].data.free.toString());
  console.log('Bob balance:', multiResults[1].data.free.toString());

  // Test 2: Query different types of storage items
  const [mixedResults, blockNumber] = await Promise.all([
    client.queryMulti([{ fn: client.query.system.account, args: [ALICE] }, { fn: client.query.system.number }]),
    client.query.system.number(),
  ]);

  assert(
    mixedResults[0].data.free === aliceAccount.data.free,
    `queryMulti result for Alice doesn't match in mixed query`,
  );
  assert(mixedResults[1] === blockNumber, `queryMulti result for block number doesn't match individual query`);

  console.log('Block number:', mixedResults[1].toString());

  // Test 3: Empty query array
  const emptyResults = await client.queryMulti([]);
  assert(emptyResults.length === 0, `Empty query should return empty array`);

  console.log('One-time queryMulti tests passed!');
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Deferred = ReturnType<typeof deferred>;

// A throw inside a subscription callback does not reach the awaiting test,
// so pass it on to the deferred instead.
function guard<A extends any[]>(d: Deferred, fn: (...args: A) => void) {
  return (...args: A) => {
    try {
      fn(...args);
    } catch (e) {
      d.reject(e);
    }
  };
}

// Wait for the deferred, then always close the subscription.
async function settle(d: Deferred, unsub: () => Promise<void>) {
  try {
    await d.promise;
  } finally {
    await unsub();
  }
}

async function testSubscriptionQueries(client: ISubstrateClient) {
  console.log('Testing subscription-based queryMulti...');

  // Test 1: Subscribe to multiple storage items
  const firstUpdate = deferred();
  let updateCount = 0;

  const unsubAccounts = await client.queryMulti(
    [
      { fn: client.query.system.account, args: [ALICE] },
      { fn: client.query.system.account, args: [BOB] },
    ],
    guard(firstUpdate, (results) => {
      updateCount++;
      console.log(`Received subscription update #${updateCount}`);

      // Verify the structure of the results
      assert(results.length === 2, `Should receive 2 results in subscription update`);
      assert(typeof results[0].data.free === 'bigint', `First result should have free balance`);
      assert(typeof results[1].data.free === 'bigint', `Second result should have free balance`);

      firstUpdate.resolve();
    }),
  );

  await settle(firstUpdate, unsubAccounts);

  // Test 2: Subscribe to block number and wait for it to advance.
  // The best block can switch between sibling forks at the same height, and the
  // legacy client then reports the same number again. So check that the number
  // moves forward overall, not on every single update.
  const MAX_BLOCK_UPDATES = 10;
  const advanced = deferred();
  let firstBlockNumber: number | undefined;
  let blockNumberUpdates = 0;

  const unsubBlockNumber = await client.queryMulti(
    [{ fn: client.query.system.number }],
    guard(advanced, ([blockNumber]) => {
      console.log(`Current block number: ${blockNumber}`);
      blockNumberUpdates++;

      if (firstBlockNumber === undefined) {
        firstBlockNumber = blockNumber;
      } else if (blockNumber >= firstBlockNumber + 2) {
        advanced.resolve();
      } else if (blockNumberUpdates >= MAX_BLOCK_UPDATES) {
        throw new Error(
          `Block number did not advance from ${firstBlockNumber} after ${blockNumberUpdates} updates (last: ${blockNumber})`,
        );
      }
    }),
  );

  await settle(advanced, unsubBlockNumber);

  // Test 3: Subscribe to empty storage
  const UNKNOWN_ADDRESS = '5GL1n2H9fkCc6K6d87L5MV3WkzWnQz4mbb9HMSNk89CpjrMv';

  const unknownChecked = deferred();

  const unsubUnknown = await client.queryMulti(
    [{ fn: client.query.system.account, args: [UNKNOWN_ADDRESS] }],
    guard(unknownChecked, ([unknownAccount]) => {
      assert(unknownAccount.data.free === 0n, 'Incorrect balance for unknown account');
      assert(unknownAccount.nonce === 0, 'Incorrect nonce for unknown account');

      unknownChecked.resolve();
    }),
  );

  await settle(unknownChecked, unsubUnknown);

  // Test 4: Test unsubscribe functionality.
  // Updates can arrive before `await client.queryMulti(...)` returns the unsub function,
  // so unsubscribe from outside the callback once enough updates have been seen.
  console.log('Testing queryMulti unsubscribe functionality...');
  const twoUpdates = deferred();
  let blockUpdates = 0;

  const unsub = await client.queryMulti(
    [{ fn: client.query.system.number }],
    guard(twoUpdates, (results) => {
      console.log(`Block number update: ${results[0]}`);
      blockUpdates++;

      if (blockUpdates >= 2) twoUpdates.resolve();
    }),
  );

  await twoUpdates.promise;

  console.log('Calling unsubscribe function...');
  await unsub();
  console.log('Unsubscribed successfully');

  console.log('Subscription-based queryMulti tests passed!');
}
