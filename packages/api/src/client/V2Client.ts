import {
  $H256,
  $Header,
  $RuntimeVersion,
  BlockHash,
  type Extrinsic,
  Hash,
  Metadata,
  PortableRegistry,
} from '@dedot/codecs';
import type { JsonRpcProvider } from '@dedot/providers';
import { u32 } from '@dedot/shape';
import {
  Callback,
  ChainSubmittableExtrinsic,
  GenericStorageQuery,
  GenericSubstrateApi,
  IRuntimeTxCall,
  ISubmittableResult,
  TxUnsub,
} from '@dedot/types';
import {
  assert,
  concatU8a,
  DedotError,
  HashFn,
  HexString,
  JsonRpcV2NotSupportedError,
  twox64Concat,
  u8aToHex,
  xxhashAsU8a,
} from '@dedot/utils';
import type { SubstrateApi } from '../chaintypes/index.js';
import {
  ConstantExecutor,
  ErrorExecutor,
  EventExecutor,
  RuntimeApiExecutorV2,
  StorageQueryExecutorV2,
  TxExecutorV2,
  ViewFunctionExecutorV2,
} from '../executor/index.js';
import { SubmittableExtrinsicV2 } from '../extrinsic/submittable/SubmittableExtrinsicV2.js';
import { Archive, ChainHead, ChainSpec, PinnedBlock, Transaction, TransactionWatch } from '../json-rpc/index.js';
import { newProxyChain } from '../proxychain.js';
import { BaseStorageQuery, NewStorageQuery } from '../storage/index.js';
import type {
  ApiOptions,
  BlockExplorer,
  BlockInfo,
  DedotClientEvent,
  ISubstrateClientAt,
  SubstrateRuntimeVersion,
  TxBroadcaster,
} from '../types.js';
import { BaseSubstrateClient, ensurePresence } from './BaseSubstrateClient.js';
import { V2BlockExplorer } from './explorer/index.js';

/**
 * @name V2Client
 * @description New promised-based API Client for Polkadot & Substrate based on JSON-RPC V2
 *
 * __Unstable, use with caution.__
 */
export class V2Client<ChainApi extends GenericSubstrateApi = SubstrateApi> // prettier-end-here
  extends BaseSubstrateClient<ChainApi, DedotClientEvent>
{
  protected _chainHead?: ChainHead;
  protected _chainSpec?: ChainSpec;
  protected _archive?: Archive;
  protected _txBroadcaster?: TxBroadcaster;
  protected _blockExplorer?: BlockExplorer;
  #hasher?: HashFn;

  /**
   * Use factory methods (`create`, `new`) to create `V2Client` instances.
   *
   * @param options
   */
  constructor(options: ApiOptions | JsonRpcProvider) {
    super('v2', options);
  }

  /**
   * Factory method to create a new V2Client instance
   *
   * @param options
   */
  static async create<ChainApi extends GenericSubstrateApi = SubstrateApi>(
    options: ApiOptions | JsonRpcProvider,
  ): Promise<V2Client<ChainApi>> {
    return new V2Client<ChainApi>(options).connect();
  }

  /**
   * Alias for __V2Client.create__
   *
   * @param options
   */
  static async new<ChainApi extends GenericSubstrateApi = SubstrateApi>(
    options: ApiOptions | JsonRpcProvider,
  ): Promise<V2Client<ChainApi>> {
    return V2Client.create(options);
  }

  get chainSpec() {
    return ensurePresence(this._chainSpec);
  }

  get chainHead() {
    return ensurePresence(this._chainHead);
  }

  get archive(): Archive | undefined {
    return this._archive;
  }

  get txBroadcaster() {
    this.chainHead; // Ensure chain head is initialized
    assert(this._txBroadcaster, 'JSON-RPC method to broadcast transactions is not supported by the server/node.');
    return this._txBroadcaster;
  }

  async #refreshSupportedMethods(generation: number) {
    let rpcMethods: string[];
    try {
      rpcMethods = (await this.rpc.rpc_methods()).methods;
    } catch {
      // Not every node exposes rpc_methods, keep what we know
      return;
    }

    if (generation !== this.initGeneration) return;

    const archive = new Archive(this, { rpcMethods });
    const archiveSupported = await archive.supported();
    if (generation !== this.initGeneration) return;

    this._archive = archiveSupported ? archive : undefined;
    if (this._archive) {
      this.chainHead.withArchive(this._archive);
    } else {
      this.chainHead.clearArchive();
    }

    const txBroadcaster = await this.#initializeTxBroadcaster(rpcMethods);
    if (generation !== this.initGeneration) return;

    this._txBroadcaster = txBroadcaster ?? this._txBroadcaster;
  }

  async #initializeTxBroadcaster(rpcMethods: string[]): Promise<TxBroadcaster | undefined> {
    const tx = new Transaction(this, { rpcMethods });
    if (await tx.supported()) return tx;

    const txWatch = new TransactionWatch(this, { rpcMethods });
    if (await txWatch.supported()) return txWatch;
  }

  /**
   * Initialize APIs before usage
   */
  protected override async doInitialize() {
    const generation = this.initGeneration;
    const shouldInitialize = !this._genesisHash;

    if (shouldInitialize) {
      const rpcMethods: string[] = (await this.rpc.rpc_methods()).methods;
      if (generation !== this.initGeneration) return;

      if (!rpcMethods.some((m) => m.startsWith('chainHead_'))) {
        throw new JsonRpcV2NotSupportedError(
          'The connected node does not support JSON-RPC v2 (no chainHead_* methods). ' +
            'Omit `rpcVersion` to auto-detect, or pass `rpcVersion: "legacy"`.',
        );
      }

      this._chainHead = new ChainHead(this, { rpcMethods });

      this._chainSpec = new ChainSpec(this, { rpcMethods });

      // Always initialize Archive, but only set up fallback if supported
      const archive = new Archive(this, { rpcMethods });

      // Set up ChainHead with Archive fallback only if Archive is supported
      if (await archive.supported()) {
        if (generation !== this.initGeneration) return;
        this._archive = archive;
        this._chainHead.withArchive(archive);
      }

      const txBroadcaster = await this.#initializeTxBroadcaster(rpcMethods);
      if (generation !== this.initGeneration) return;

      this._txBroadcaster = txBroadcaster;
      this._blockExplorer = new V2BlockExplorer(this);
    } else {
      // Reconnected, possibly to a different node: what it supports can differ (e.g: an
      // endpoint without archive_*), so look again instead of relying on the previous node
      await this.#refreshSupportedMethods(generation);
      if (generation !== this.initGeneration) return;
    }

    // Fetching node information
    if (shouldInitialize) {
      let [_, genesisHash] = await Promise.all([
        this.chainHead.follow(true),
        this.chainSpec.genesisHash().catch(() => undefined),
      ]);
      if (generation !== this.initGeneration) return;

      const resolvedGenesisHash = genesisHash || (await this.#getGenesisHashFallback());
      if (generation !== this.initGeneration) return;

      this._genesisHash = resolvedGenesisHash;
    } else {
      await this.chainHead.follow(true);
      if (generation !== this.initGeneration) return;
    }

    const newBestRuntime = await this.chainHead.bestRuntimeVersion();
    if (generation !== this.initGeneration) return;

    if (!this._runtimeVersion || newBestRuntime.specVersion !== this._runtimeVersion.specVersion) {
      const prevRuntimeVersion = this._runtimeVersion;
      await this.setupMetadata(undefined, newBestRuntime, generation);
      if (generation !== this.initGeneration) return;

      if (this._runtimeVersion === prevRuntimeVersion) {
        this._runtimeVersion = newBestRuntime;
        this.doneRuntimeUpgrade();
      }
    }

    if (shouldInitialize) {
      this.subscribeRuntimeUpgrades();

      this.chainHead.on('newBlock', (...args) => this.emit('newBlock', ...args));
      this.chainHead.on('bestBlock', (...args) => this.emit('bestBlock', ...args));
      this.chainHead.on('finalizedBlock', (...args) => this.emit('finalizedBlock', ...args));
      this.chainHead.on('bestChainChanged', (...args) => this.emit('bestChainChanged', ...args));
    }
  }

  /**
   * Ref: https://github.com/paritytech/polkadot-sdk/blob/bbd51ce867967f71657b901f1a956ad4f75d352e/substrate/frame/system/src/lib.rs#L909-L913
   * @private
   */
  async #getGenesisHashFallback(): Promise<HexString> {
    const pallet = xxhashAsU8a('System', 128);
    const item = xxhashAsU8a('BlockHash', 128);
    const blockHeightAt0 = twox64Concat(u32.encode(0));

    const key = u8aToHex(concatU8a(pallet, item, blockHeightAt0));

    const storageValue = await this.chainHead.storage([{ type: 'value', key }]);

    const rawGenesisHash = storageValue.at(0)?.value;
    assert(rawGenesisHash, 'Genesis hash not found!');

    // Here we assume that in most case the hash is stored as a H256
    return $H256.tryDecode(rawGenesisHash);
  }

  protected subscribeRuntimeUpgrades() {
    let checking = false;

    this.chainHead.on('bestBlock', async (block: PinnedBlock) => {
      if (checking || !block.runtime) return;
      if (block.runtime.specVersion === this._runtimeVersion?.specVersion && !this._runtimeUpgrading) return;

      checking = true;

      try {
        await this.onRuntimeUpgrade(block);
      } catch (e) {
        if (this._runtimeVersion) {
          console.warn(
            `Failed to check runtime upgrade at block #${block.number}, retrying on the next best block...`,
            e,
          );
        }
      } finally {
        checking = false;
      }
    });

    this.#subscribeStalingDetection();
  }

  protected onRuntimeUpgrade = async (block: PinnedBlock) => {
    if (!block.runtime) return;

    const blockInfo: BlockInfo = {
      hash: block.hash,
      number: block.number,
      parent: block.parent,
      runtimeUpgraded: block.runtimeUpgraded === true,
    };

    await this.applyRuntimeUpgrade(block.runtime, blockInfo);
  };

  protected override async detectHasher(): Promise<HashFn | undefined> {
    // Here we assume that hasher method of a chain is less likely to change via runtime upgrades
    // So for now, we only need to detect it in initial connection and reuse it later
    if (this.#hasher || this.options.hasher) return this.#hasher || this.options.hasher;

    return await this.chainHead.hasher();
  }

  protected override async setMetadata(metadata: Metadata, hasher?: HashFn) {
    if (!this.#hasher && hasher && hasher !== this.options.hasher) {
      this.#hasher = hasher;
    }

    await super.setMetadata(metadata, this.#hasher || this.options.hasher);
  }

  #subscribeStalingDetection() {
    const stalingDetectionFn = this.getStalingDetectionFn();
    if (!stalingDetectionFn) return;

    this.chainHead.on('bestBlock', stalingDetectionFn);

    // Arm the watchdog immediately after initialization so an endpoint that stops
    // producing blocks right after connecting is still detected (don't wait for the next block)
    stalingDetectionFn();
  }

  protected override async beforeDisconnect(): Promise<void> {
    await this.chainHead.unfollow();
  }

  protected override cleanUp() {
    super.cleanUp();
    // Operations waiting for a reconnection would otherwise wait forever
    this._chainHead?.abortReconnection();
    this._chainHead = undefined;
    this._chainSpec = undefined;
    this._archive = undefined;
    this._txBroadcaster = undefined;
    this._blockExplorer = undefined;
  }

  /**
   * @description Clear local cache, API at-block cache, and ChainHead cache
   * @param keepMetadataCache Keep the metadata cache, only clear other caches.
   */
  async clearCache(keepMetadataCache: boolean = false) {
    await super.clearCache(keepMetadataCache);
    this._chainHead?.clearCache();
  }

  override get query(): ChainApi['query'] {
    return newProxyChain({
      executor: new StorageQueryExecutorV2(this, this.chainHead),
    }) as ChainApi['query'];
  }

  override get view(): ChainApi['view'] {
    return newProxyChain({
      executor: new ViewFunctionExecutorV2(this, this.chainHead),
    }) as ChainApi['view'];
  }

  override get call(): ChainApi['call'] {
    return this.callAt();
  }

  protected override callAt(blockHash?: BlockHash, runtimeVersion?: SubstrateRuntimeVersion): ChainApi['call'] {
    return newProxyChain({
      executor: new RuntimeApiExecutorV2(this, this.chainHead, blockHash, runtimeVersion),
    }) as ChainApi['call'];
  }

  override get tx(): ChainApi['tx'] {
    return newProxyChain({ executor: new TxExecutorV2(this) }) as ChainApi['tx'];
  }

  get block(): BlockExplorer {
    return ensurePresence(this._blockExplorer);
  }

  /**
   * Get a new API instance at a specific block hash
   * Supports both pinned blocks (via ChainHead) and historical blocks (via Archive fallback)
   *
   * @param hash
   */
  async at<ChainApiAt extends GenericSubstrateApi = ChainApi>(
    hash: BlockHash,
  ): Promise<ISubstrateClientAt<ChainApiAt>> {
    const cached = this._apiAtCache.get<ISubstrateClientAt<ChainApiAt>>(hash);
    if (cached) return cached;

    let parentVersion: SubstrateRuntimeVersion;
    let parentHash: Hash;

    // Try to get block info from ChainHead first (for pinned blocks)
    const targetBlock = this.chainHead.findBlock(hash);
    if (targetBlock) {
      if (hash === this.genesisHash) {
        parentHash = hash;
        parentVersion = targetBlock.runtime!;
      } else {
        parentHash = targetBlock.parent;
        const parentBlock = this.chainHead.findBlock(parentHash);
        parentVersion = parentBlock?.runtime as SubstrateRuntimeVersion;
      }

      // fallback to fetching on-chain runtime if we can't find it in the block
      if (!parentVersion) {
        parentVersion = this.toSubstrateRuntimeVersion(await this.callAt(parentHash).core.version());
      }
    } else {
      // Block not pinned, try via Archive fallback if supported
      if (this._archive && (await this._archive.supported())) {
        try {
          if (hash === this.genesisHash) {
            parentHash = hash;
          } else {
            const rawHeader = await this._archive.header(hash);
            assert(rawHeader, `Header for block ${hash} not found`);
            const header = $Header.tryDecode(rawHeader);
            parentHash = header.parentHash;
          }

          // Fetch runtime version via Archive
          const runtimeRaw = await this._archive.call('Core_version', '0x', parentHash);
          assert(runtimeRaw, 'Runtime Version Not Found');
          parentVersion = this.toSubstrateRuntimeVersion($RuntimeVersion.tryDecode(runtimeRaw));
        } catch (error) {
          throw new DedotError(`Unable to fetch runtime version for block ${hash}: ${error}`);
        }
      } else {
        throw new DedotError('Block is not pinned and Archive JSON-RPC is not supported by the server/node!');
      }
    }

    let metadata = this.metadata;
    let registry: any = this.registry;
    if (parentVersion && parentVersion.specVersion !== this.runtimeVersion.specVersion) {
      const cachedMetadata = this.findMetadataInCache(parentVersion.specVersion);
      if (cachedMetadata) {
        metadata = cachedMetadata[0];
        registry = cachedMetadata[1];
      } else {
        metadata = await this.fetchMetadata(parentHash, parentVersion);
        registry = new PortableRegistry<ChainApiAt['types']>(metadata.latest, this.#hasher || this.options.hasher);
      }
    }

    const api = {
      rpcVersion: 'v2',
      atBlockHash: hash,
      options: this.options,
      genesisHash: this.genesisHash,
      runtimeVersion: parentVersion,
      metadata,
      registry,
      rpc: this.rpc,
    } as ISubstrateClientAt<ChainApiAt>;

    api.consts = newProxyChain({ executor: new ConstantExecutor(api) }) as ChainApiAt['consts'];
    api.events = newProxyChain({ executor: new EventExecutor(api) }) as ChainApiAt['events'];
    api.errors = newProxyChain({ executor: new ErrorExecutor(api) }) as ChainApiAt['errors'];
    api.query = newProxyChain({
      executor: new StorageQueryExecutorV2(api, this.chainHead),
    }) as ChainApiAt['query'];
    api.call = newProxyChain({ executor: new RuntimeApiExecutorV2(api, this.chainHead) }) as ChainApiAt['call'];
    api.view = newProxyChain({
      executor: new ViewFunctionExecutorV2(api, this.chainHead),
    }) as ChainApiAt['view'];

    // @ts-ignore Add queryMulti implementation for at-block queries
    api.queryMulti = (queries: { fn: GenericStorageQuery; args?: any[] }[]) => {
      return this.internalQueryMulti(queries, undefined, hash);
    };

    this._apiAtCache.set(hash, api);

    return api;
  }

  protected override getStorageQuery(): BaseStorageQuery {
    return new NewStorageQuery(this);
  }

  sendTx(
    tx: HexString | Extrinsic,
    callback?: Callback<ISubmittableResult<ChainApi['types']['EventRecord']>>,
  ): TxUnsub {
    return SubmittableExtrinsicV2.fromTx(this, tx) // --
      .send((result) => {
        callback && callback(result);
      });
  }

  toTx(tx: HexString | Uint8Array | Extrinsic | IRuntimeTxCall): ChainSubmittableExtrinsic<ChainApi> {
    return SubmittableExtrinsicV2.fromTx(this, tx);
  }
}
