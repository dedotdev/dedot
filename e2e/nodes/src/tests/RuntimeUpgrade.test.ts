import { BlockInfo, DedotClient, SubstrateRuntimeVersion, WsProvider } from 'dedot';
import { blake2AsHex, u8aToHex } from 'dedot/utils';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { devPairs } from '../utils';

const ENDPOINT = process.env.RUNTIME_UPGRADE_ENDPOINT || 'ws://127.0.0.1:9966';
const WASM_PATH = process.env.RUNTIME_UPGRADE_WASM_PATH;

interface UpgradeEvent {
  runtimeVersion: SubstrateRuntimeVersion;
  block: BlockInfo;
}

const waitForNextUpgrade = (client: DedotClient, timeoutMs = 30_000): Promise<UpgradeEvent> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for runtimeUpgraded on ${client.rpcVersion} client`)),
      timeoutMs,
    );
    client.once('runtimeUpgraded', (runtimeVersion, block) => {
      clearTimeout(timer);
      resolve({ runtimeVersion, block });
    });
  });

describe.skipIf(!WASM_PATH)('Real On-Chain WASM Runtime Upgrade', () => {
  const { alice, bob } = devPairs();

  let v2Client: DedotClient;
  let legacyClient: DedotClient;

  beforeAll(async () => {
    v2Client = await DedotClient.new({
      provider: new WsProvider(ENDPOINT),
      rpcVersion: 'v2',
      cacheMetadata: false,
    });
    legacyClient = await DedotClient.legacy({
      provider: new WsProvider(ENDPOINT),
      cacheMetadata: false,
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([v2Client?.disconnect(), legacyClient?.disconnect()]);
  });

  it('upgrades live runtime via authorizeUpgradeWithoutChecks + applyAuthorizedUpgrade on both V2 and Legacy', async () => {
    expect(v2Client.rpcVersion).toBe('v2');
    expect(legacyClient.rpcVersion).toBe('legacy');
    expect(v2Client.genesisHash).toBe(legacyClient.genesisHash);

    const initialSpecVersion = v2Client.runtimeVersion.specVersion;
    expect(legacyClient.runtimeVersion.specVersion).toBe(initialSpecVersion);
    expect(initialSpecVersion).toBeGreaterThan(0);

    const initialV2Metadata = v2Client.metadata;
    const initialV2Registry = v2Client.registry;

    const initialLegacyMetadata = legacyClient.metadata;
    const initialLegacyRegistry = legacyClient.registry;

    // Confirm dev chain spec patched Sudo::Key to //Alice
    const sudoKey = await (v2Client.query as any).sudo.key();
    expect(sudoKey?.address?.(42)).toBe(alice.address);

    // Record a pre-upgrade finalized block to verify historical `.at()` across the upgrade boundary
    const preUpgradeBlockHash = (await legacyClient.rpc.chain_getFinalizedHead())!;
    expect(preUpgradeBlockHash).toMatch(/^0x[0-9a-f]{64}$/);

    // Track every `runtimeUpgraded` emission to verify it fires exactly once per client
    const v2Upgrades: UpgradeEvent[] = [];
    const legacyUpgrades: UpgradeEvent[] = [];
    const unsubV2 = v2Client.on('runtimeUpgraded', (runtimeVersion, block) => {
      v2Upgrades.push({ runtimeVersion, block });
    });
    const unsubLegacy = legacyClient.on('runtimeUpgraded', (runtimeVersion, block) => {
      legacyUpgrades.push({ runtimeVersion, block });
    });

    const v2UpgradedPromise = waitForNextUpgrade(v2Client);
    const legacyUpgradedPromise = waitForNextUpgrade(legacyClient);

    // Keep live storage queries running across the upgrade boundary on both clients
    let querying = true;
    const queryErrors: unknown[] = [];
    const backgroundReads = (async () => {
      while (querying) {
        try {
          await Promise.all([v2Client.query.system.number(), legacyClient.query.system.number()]);
        } catch (err) {
          queryErrors.push(err);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    })();

    try {
      const wasmBytes = new Uint8Array(fs.readFileSync(WASM_PATH!));
      const wasmHex = u8aToHex(wasmBytes);
      const codeHash = blake2AsHex(wasmBytes, 256);

      // 1. Authorize the new WASM hash via sudo (tiny 32-byte call)
      const authorizeCall = (v2Client.tx as any).system.authorizeUpgradeWithoutChecks(codeHash).call;
      const authResult = await (v2Client.tx as any).sudo
        .sudoUncheckedWeight(authorizeCall, { refTime: 0n, proofSize: 0n })
        .signAndSend(alice)
        .untilFinalized();

      const authEvents = authResult.events.map((e: any) => `${e.event.pallet}.${e.event.palletEvent?.name}`);
      expect(authEvents).toContain('System.UpgradeAuthorized');

      // 2. Apply the authorized upgrade (unsigned Operational/Mandatory extrinsic)
      const applyResult = await (v2Client.tx as any).system.applyAuthorizedUpgrade(wasmHex).send().untilFinalized();

      const applyEvents = applyResult.events.map((e: any) => `${e.event.pallet}.${e.event.palletEvent?.name}`);
      expect(applyEvents).toContain('System.ExtrinsicSuccess');

      // 3. Both V2 and Legacy must detect the real runtime upgrade and rebuild metadata/registry
      const [v2Event, legacyEvent] = await Promise.all([v2UpgradedPromise, legacyUpgradedPromise]);

      const upgradedSpecVersion = v2Event.runtimeVersion.specVersion;
      expect(upgradedSpecVersion).toBeGreaterThan(initialSpecVersion);
      expect(legacyEvent.runtimeVersion.specVersion).toBe(upgradedSpecVersion);

      expect(v2Event.block.hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(v2Event.block.number).toBeGreaterThan(0);
      expect(v2Event.block.runtimeUpgraded).toBe(true);

      expect(legacyEvent.block.hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(legacyEvent.block.number).toBeGreaterThan(0);
      expect(legacyEvent.block.runtimeUpgraded).toBe(true);

      // State, metadata, registry, and async getter must all reflect the new runtime atomically
      for (const [client, initialMetadata, initialRegistry] of [
        [v2Client, initialV2Metadata, initialV2Registry],
        [legacyClient, initialLegacyMetadata, initialLegacyRegistry],
      ] as const) {
        expect(client.runtimeVersion.specVersion).toBe(upgradedSpecVersion);
        expect((await client.getRuntimeVersion()).specVersion).toBe(upgradedSpecVersion);
        expect(client.metadata).not.toBe(initialMetadata);
        expect(client.registry).not.toBe(initialRegistry);
      }

      // 4. Post-upgrade live storage queries decode cleanly under the new metadata
      const [v2BlockNum, legacyBlockNum, aliceAccount] = await Promise.all([
        v2Client.query.system.number(),
        legacyClient.query.system.number(),
        v2Client.query.system.account(alice.address),
      ]);
      expect(v2BlockNum).toBeGreaterThanOrEqual(v2Event.block.number);
      expect(legacyBlockNum).toBeGreaterThanOrEqual(legacyEvent.block.number);
      expect(aliceAccount.data.free).toBeGreaterThan(0n);

      // 5. Post-upgrade signed transactions encode, sign, and finalize with the new specVersion/metadata
      const [v2TxResult, legacyTxResult] = await Promise.all([
        v2Client.tx.system.remarkWithEvent('post-upgrade-v2').signAndSend(bob).untilFinalized(),
        legacyClient.tx.system.remarkWithEvent('post-upgrade-legacy').signAndSend(alice).untilFinalized(),
      ]);
      expect(v2TxResult.status.type).toBe('Finalized');
      expect(legacyTxResult.status.type).toBe('Finalized');

      // 6. Historical `.at(preUpgradeBlockHash)` still resolves the pre-upgrade runtime & metadata
      const [v2AtOld, legacyAtOld] = await Promise.all([
        v2Client.at(preUpgradeBlockHash),
        legacyClient.at(preUpgradeBlockHash),
      ]);
      expect(v2AtOld.runtimeVersion.specVersion).toBe(initialSpecVersion);
      expect(legacyAtOld.runtimeVersion.specVersion).toBe(initialSpecVersion);
      expect(await v2AtOld.query.system.number()).toBeLessThan(v2Event.block.number);
      expect(await legacyAtOld.query.system.number()).toBeLessThan(legacyEvent.block.number);

      // 7. No duplicate `runtimeUpgraded` emissions on subsequent blocks
      expect(v2Upgrades).toHaveLength(1);
      expect(legacyUpgrades).toHaveLength(1);
      expect(queryErrors).toEqual([]);
    } finally {
      querying = false;
      await backgroundReads;
      unsubV2();
      unsubLegacy();
    }
  });
});
