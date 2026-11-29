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
  await testWithClient(await DedotClient.new(new WsProvider(wsUri)));
}

async function testWithLegacyClient(wsUri: string) {
  await testWithClient(await DedotClient.legacy(new WsProvider(wsUri)));
}

async function testWithClient(client: ISubstrateClient) {
  let failed = false;
  try {
    // Test one-time queries
    await testOneTimeQueries(client);

    // Test subscription-based queries
    await testSubscriptionQueries(client);
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    // Always disconnect, but don't let a disconnect error hide the real failure
    try {
      await client.disconnect();
    } catch (e) {
      if (!failed) throw e;
      console.log('Disconnect also failed', e);
    }
  }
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
  // A callback can reject before settle() awaits the promise; don't let that
  // count as an unhandled rejection (settle still sees the error).
  promise.catch(() => {});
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

// Calling the returned function more than once runs `fn` only once.
function once(fn: () => Promise<void>) {
  let result: Promise<void> | undefined;
  return () => (result ??= fn());
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Wait for the deferred (failing after `timeoutMs`), then always close the subscription.
// If the wait already failed, an error from unsub is only logged, so it does not hide the real failure.
async function settle(d: Deferred, unsub: () => Promise<void>, label: string, timeoutMs = 20_000) {
  const timer = setTimeout(() => d.reject(new Error(`${label}: timed out after ${timeoutMs}ms`)), timeoutMs);
  let failed = false;
  try {
    await d.promise;
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    clearTimeout(timer);
    try {
      await unsub();
    } catch (e) {
      if (!failed) throw e;
      console.log(`${label}: unsubscribe also failed`, e);
    }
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

  await settle(firstUpdate, unsubAccounts, 'Account subscription');

  // Test 2: Subscribe to block number and wait for it to advance.
  // The best block can switch between sibling forks at the same height, and the
  // legacy client then reports the same number again. So check that the number
  // moves forward overall, not on every single update.
  const advanced = deferred();
  let firstBlockNumber: number | undefined;

  const unsubBlockNumber = await client.queryMulti(
    [{ fn: client.query.system.number }],
    guard(advanced, ([blockNumber]) => {
      console.log(`Current block number: ${blockNumber}`);

      if (firstBlockNumber === undefined) {
        firstBlockNumber = blockNumber;
      } else if (blockNumber >= firstBlockNumber + 2) {
        advanced.resolve();
      }
    }),
  );

  // Needs ~2 blocks (6s each); leave room for missed slots on a slow runner
  await settle(advanced, unsubBlockNumber, 'Block number should advance', 40_000);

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

  await settle(unknownChecked, unsubUnknown, 'Empty storage subscription');

  // Test 4: Unsubscribe from inside the callback.
  // Updates can arrive before `await client.queryMulti(...)` returns the unsub function,
  // so only unsubscribe on an update that comes after it is set.
  console.log('Testing queryMulti unsubscribe functionality...');
  const unsubscribed = deferred();
  let blockUpdates = 0;
  let unsub: (() => Promise<void>) | undefined;
  let unsubCalled = false;

  unsub = once(
    await client.queryMulti(
      [{ fn: client.query.system.number }],
      guard(unsubscribed, (results) => {
        console.log(`Block number update: ${results[0]}`);
        blockUpdates++;

        if (blockUpdates >= 2 && unsub && !unsubCalled) {
          unsubCalled = true;
          console.log('Calling unsubscribe function...');
          unsub().then(unsubscribed.resolve, unsubscribed.reject);
        }
      }),
    ),
  );

  await settle(unsubscribed, unsub, 'Unsubscribe');
  console.log('Unsubscribed successfully');

  // No more updates should arrive once unsubscribed: wait more than one block time (~6s).
  const updatesAfterUnsub = blockUpdates;
  await sleep(8_000);
  assert(
    blockUpdates === updatesAfterUnsub,
    `Received ${blockUpdates - updatesAfterUnsub} update(s) after unsubscribing`,
  );

  console.log('Subscription-based queryMulti tests passed!');
}
