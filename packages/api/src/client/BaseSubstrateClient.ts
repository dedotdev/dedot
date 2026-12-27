import {
  $Metadata,
  BlockHash,
  Extrinsic,
  Hash,
  Metadata,
  PortableRegistry,
  RuntimeVersion,
  StorageDataLike,
} from '@dedot/codecs';
import { type JsonRpcProvider, MaxRetryAttemptedError, WsProvider } from '@dedot/providers';
import { type IStorage, LocalStorage } from '@dedot/storage';
import {
  Callback,
  ChainSubmittableExtrinsic,
  GenericStorageQuery,
  GenericSubstrateApi,
  InjectedSigner,
  IRuntimeTxCall,
  ISubmittableResult,
  Query,
  QueryFnResult,
  RpcVersion,
  TxUnsub,
  Unsub,
} from '@dedot/types';
import {
  calcRuntimeApiHash,
  deferred,
  Deferred,
  DedotError,
  ensurePresence as _ensurePresence,
  HashFn,
  HexString,
  JsonRpcV2NotSupportedError,
  LRUCache,
  noop,
  u8aToHex,
  waitFor,
} from '@dedot/utils';
import type { SubstrateApi } from '../chaintypes/index.js';
import { ConstantExecutor, ErrorExecutor, EventExecutor } from '../executor/index.js';
import { isJsonRpcProvider, JsonRpcClient } from '../json-rpc/index.js';
import { newProxyChain } from '../proxychain.js';
import { BaseStorageQuery, QueryableStorage } from '../storage/index.js';
import type {
  ApiEvent,
  ApiOptions,
  BlockExplorer,
  BlockInfo,
  EventHandlerFn,
  IChainSpec,
  ISubstrateClient,
  ISubstrateClientAt,
  JsonRpcClientOptions,
  MetadataKey,
  SubstrateRuntimeVersion,
} from '../types.js';

const SUPPORTED_METADATA_VERSIONS = [16, 15, 14];
const MetadataApiHash = calcRuntimeApiHash('Metadata'); // 0x37e397fc7c91f5e4
const API_AT_CACHE_CAPACITY = 64;
const API_AT_CACHE_TTL = 300_000; // 5 minutes

const MESSAGE: string = 'Make sure to call `.connect()` method first before using the API interfaces.';

export function ensurePresence<T>(value: T): NonNullable<T> {
  return _ensurePresence(value, MESSAGE);
}

/**
 * @name BaseSubstrateClient
 * @description Base & shared abstraction for Substrate API Clients
 */
export abstract class BaseSubstrateClient<
  ChainApi extends GenericSubstrateApi = SubstrateApi,
  Events extends string = ApiEvent,
>
  extends JsonRpcClient<ChainApi, Events>
  implements ISubstrateClient<ChainApi, Events>
{
  protected _options: ApiOptions;

  protected _registry?: PortableRegistry<ChainApi['types']>;
  protected _metadata?: Metadata;

  protected _genesisHash?: Hash;
  protected _runtimeVersion?: SubstrateRuntimeVersion;

  protected _localCache?: IStorage;
  protected _runtimeUpgrading?: Deferred<void>;
  protected _apiAtCache: LRUCache;
  #stalingWatchdogTimer?: ReturnType<typeof setTimeout>;

  // Whether the client has completed an initialization since it was last cleaned up
  #initialized: boolean = false;
  // Consecutive initialization failures that were answered with an endpoint switch
  #initFailures: number = 0;
  // The endpoints those failures happened on
  #initFailedEndpoints: Set<string | undefined> = new Set();
  // The initialization in progress. Replaced by the next connection, dropped by cleanUp()
  #initAttempt?: { endpoint?: string };

  protected constructor(
    public rpcVersion: RpcVersion,
    options: JsonRpcClientOptions | JsonRpcProvider,
  ) {
    super(options);
    this._options = this.normalizeOptions(options);
    this._apiAtCache = new LRUCache(API_AT_CACHE_CAPACITY, API_AT_CACHE_TTL);
  }

  /// --- Internal logics
  protected normalizeOptions(options: ApiOptions | JsonRpcProvider): ApiOptions {
    const defaultOptions = { throwOnUnknownApi: true };

    if (isJsonRpcProvider(options)) {
      return { ...defaultOptions, provider: options };
    } else {
      return { ...defaultOptions, ...options } as ApiOptions;
    }
  }

  protected async initializeLocalCache() {
    if (!this._options.cacheMetadata) return;

    // Initialize local cache
    if (this._options.cacheStorage) {
      this._localCache = this._options.cacheStorage;
      return;
    }

    try {
      this._localCache = new LocalStorage();
    } catch {
      throw new Error('localStorage is not available for caching, please provide a cacheStorage option');
    }
  }

  /**
   * Load the metadata of `runtimeVersion` (options -> local cache -> network), then commit metadata,
   * registry & runtime version in one synchronous step, so they never get out of sync.
   *
   * @returns `false` if nothing was committed: a newer runtime, connection or a disconnect came first
   */
  protected async setupMetadata(
    preloadMetadata: Metadata | undefined,
    runtimeVersion: SubstrateRuntimeVersion,
    superseded: () => boolean = () => false,
  ): Promise<boolean> {
    const prevRuntimeVersion = this._runtimeVersion;
    const metadataKey = this.getMetadataKey(runtimeVersion);

    let metadata = preloadMetadata ?? this.getMetadataFromOptions(runtimeVersion);
    let shouldUpdateCache = !!preloadMetadata;

    if (!metadata && this._localCache && this._options.cacheMetadata) {
      try {
        const cachedRawMetadata = await this._localCache.get(metadataKey);
        if (cachedRawMetadata) metadata = $Metadata.tryDecode(cachedRawMetadata);
      } catch (e) {
        console.error('Cannot decode raw metadata, try fetching fresh metadata from chain.', e);
      }
    }

    if (superseded()) return false;

    if (!metadata) {
      metadata = await this.fetchMetadata(undefined, runtimeVersion);
      if (superseded()) return false;
      shouldUpdateCache = !!this._options.cacheMetadata;
    }

    if (shouldUpdateCache && this._localCache) {
      await this.safeSetMetadataToCache(metadataKey, u8aToHex($Metadata.tryEncode(metadata)));
    }

    const hasher = await this.detectHasher(metadata);
    if (superseded() || this._runtimeVersion !== prevRuntimeVersion) return false;

    this._metadata = metadata;
    this._registry = new PortableRegistry<ChainApi['types']>(metadata.latest, hasher);
    this._runtimeVersion = runtimeVersion;
    this.doneRuntimeUpgrade();

    return true;
  }

  /**
   * Safely set metadata to cache with fallback cleanup if storage limit is exceeded
   */
  protected async safeSetMetadataToCache(key: string, value: string): Promise<void> {
    if (!this._localCache) return;

    try {
      // First attempt to set the metadata
      await this._localCache.set(key, value);
    } catch (error) {
      console.warn('Failed to store metadata in cache, attempting to clean up old entries:', error);

      try {
        // Get all keys that start with RAW_META/
        const allKeys = await this._localCache.keys();
        const metadataKeys = allKeys.filter((k) => k.startsWith('RAW_META/') && k !== key);

        // Remove all other metadata entries
        for (const metaKey of metadataKeys) {
          await this._localCache.remove(metaKey);
        }

        console.info(`Cleaned up ${metadataKeys.length} old metadata entries, trying again`);

        // Try again after cleanup
        await this._localCache.set(key, value);
      } catch (cleanupError) {
        // If it still fails after cleanup, log the error but continue
        console.error('Failed to store metadata even after cleanup:', cleanupError);
      }
    }
  }

  protected async detectHasher(_metadata: Metadata): Promise<HashFn | undefined> {
    return this.options.hasher;
  }

  protected getMetadataKey(runtime?: SubstrateRuntimeVersion): MetadataKey {
    return `RAW_META/${this._genesisHash || '0x'}/${runtime?.specVersion || '---'}`;
  }

  get currentMetadataKey(): string {
    return this.getMetadataKey(this._runtimeVersion);
  }

  protected async shouldPreloadMetadata() {
    if (this._options.metadata && Object.keys(this._options.metadata).length) {
      return false;
    }

    if (!this._options.cacheMetadata || !this._localCache) {
      return true;
    }

    // TODO improve this
    const keys = await this._localCache.keys();
    return !keys.some((k) => k.startsWith('RAW_META/'));
  }

  protected getMetadataFromOptions(runtime?: SubstrateRuntimeVersion): Metadata | undefined {
    if (!runtime || !this.options.metadata) return;

    const key = this.getMetadataKey(runtime);
    if (this.options.metadata[key]) {
      return $Metadata.tryDecode(this.options.metadata[key]);
    }
  }

  /**
   * Find metadata from cached API instances by specVersion
   * This allows reusing metadata from previously created API instances
   * instead of downloading it again from the network
   */
  protected findMetadataInCache(specVersion: number): [Metadata, PortableRegistry] | undefined {
    const entries = this._apiAtCache.entries();

    for (const [_, apiInstance] of entries) {
      const api = apiInstance as ISubstrateClientAt<any>;
      if (api?.runtimeVersion?.specVersion === specVersion) {
        return [api.metadata, api.registry];
      }
    }

    return undefined;
  }

  protected async fetchMetadata(hash?: BlockHash, runtime?: SubstrateRuntimeVersion): Promise<Metadata> {
    // First try finding metadata from the provided option
    const optionMetadata = this.getMetadataFromOptions(runtime);
    if (optionMetadata) return optionMetadata;

    // Last resort: download metadata from the network
    // If there is no runtime, we assume that the node supports Metadata Api V2
    const supportedV2 = runtime ? runtime.apis[MetadataApiHash] === 2 : true;

    if (supportedV2) {
      const versions: number[] = ((await this.callAt(hash, runtime).metadata.metadataVersions()) as number[]) // --
        .filter((v) => SUPPORTED_METADATA_VERSIONS.includes(v))
        .sort((a, b) => b - a); // sort desc, bigger first

      for (const version of versions) {
        try {
          const rawMetadata = await this.callAt(hash, runtime).metadata.metadataAtVersion(version);
          if (!rawMetadata) continue;

          return $Metadata.tryDecode(rawMetadata);
        } catch {}
      }
    }

    try {
      return $Metadata.tryDecode(await this.callAt(hash, runtime).metadata.metadata());
    } catch (e) {
      if (this.rpcVersion === 'v2') throw e;

      return hash ? await this.rpc.state_getMetadata(hash) : await this.rpc.state_getMetadata();
    }
  }

  /**
   * Set up staling detection with timeout reset logic.
   * Returns a callback function that should be called on each activity (block/event).
   *
   * @returns A function to call on each activity to reset the timeout
   */
  protected getStalingDetectionFn(): (() => void) | undefined {
    const timeout = this._options.stalingDetectionTimeout ?? 30_000; // default to 30 seconds

    if (timeout === 0 || !(this.provider instanceof WsProvider)) {
      return;
    }

    return () => {
      this.cleanupStalingDetection();

      this.#stalingWatchdogTimer = setTimeout(() => {
        console.warn(`No new blocks received for over ${timeout}ms, triggering reconnection with endpoint switch...`);
        (this.provider as WsProvider).disconnect(true).catch(noop);
      }, timeout);
    };
  }

  /**
   * Clean up staling detection timer
   */
  protected cleanupStalingDetection() {
    if (this.#stalingWatchdogTimer) {
      clearTimeout(this.#stalingWatchdogTimer);
      this.#stalingWatchdogTimer = undefined;
    }
  }

  protected cleanUp() {
    this.#initAttempt = undefined;
    this.#initialized = false;
    this._registry = undefined;
    this._metadata = undefined;
    this._genesisHash = undefined;
    this._runtimeVersion = undefined;
    this.doneRuntimeUpgrade();
    this._localCache = undefined;
    this._apiAtCache.clear();
    this.cleanupStalingDetection();
  }

  /**
   * @description Clear local cache and API at-block cache
   * @param keepMetadataCache Keep the metadata cache, only clear other caches.
   */
  async clearCache(keepMetadataCache: boolean = false): Promise<void> {
    if (!keepMetadataCache) {
      await this._localCache?.clear();
    }

    this._apiAtCache.clear();
  }

  protected async doConnect(): Promise<this> {
    // @ts-ignore
    this.on('connected', this.onConnected);
    // @ts-ignore
    this.on('disconnected', this.onDisconnected);

    return new Promise<this>((resolve, reject) => {
      // Only reject on initialization errors (via the internal 'initError' event)
      // or when the provider gives up reconnecting (MaxRetryAttemptedError).
      // Transient provider errors (e.g., socket errors while the provider is retrying
      // another endpoint) should not reject the pending connect() promise — terminal
      // provider errors already reject through provider.connect() in JsonRpcClient.
      const doReject = (err: unknown) => {
        offInitError();
        offError();

        const error = err instanceof Error ? err : new Error(String(err));

        // Nothing may keep running once connect() failed: the caller might not even hold the client
        // (e.g: `DedotClient.new()` throws). JSON-RPC v2 not being supported is left to DedotClient,
        // which falls back to legacy JSON-RPC on the same provider.
        if (error instanceof JsonRpcV2NotSupportedError) {
          reject(error);
        } else {
          this.disconnect()
            .catch(noop)
            .finally(() => reject(error));
        }
      };

      // @ts-ignore
      const offInitError = this.on('initError', doReject);
      // @ts-ignore
      const offError = this.on('error', (err: unknown) => {
        if (err instanceof MaxRetryAttemptedError) doReject(err);
      });
      // @ts-ignore
      this.once('ready', () => {
        offInitError();
        offError();
        resolve(this);
      });
    });
  }

  protected onConnected = async (endpoint?: string) => {
    const dropped = this.#initAttempt;
    if (!this.#initialized) this.cleanUp();

    const attempt = (this.#initAttempt = { endpoint });
    const superseded = () => this.#initAttempt !== attempt;

    try {
      // The previous connection dropped before its initialization finished, that is a failure too
      if (dropped && this.countInitFailure(dropped.endpoint)) {
        this.#initAttempt = undefined;
        console.error(`Failed to initialize the client after ${this.#initFailures} attempts, giving up.`);
        const error = new DedotError(`Connection to ${dropped.endpoint} dropped while initializing the client`);
        // @ts-ignore — keep emitting 'error' for external observability
        this.emit('error', error);
        // @ts-ignore — surface init failure so the pending connect() promise can reject
        this.emit('initError', error);
        return;
      }

      await this.initialize(superseded);
      if (superseded()) return;

      this.#initAttempt = undefined;
      this.#initialized = true;
      this.#initFailures = 0;
      this.#initFailedEndpoints.clear();

      // @ts-ignore
      this.emit('ready');
    } catch (e: any) {
      if (superseded()) return;
      this.#initAttempt = undefined;

      // @ts-ignore — keep emitting 'error' for external observability
      this.emit('error', e);

      // If the endpoint misbehaves during initialization and the provider supports
      // automatic retry, switch over to a different endpoint and re-initialize there
      // instead of giving up on the current one
      if (this.shouldSwitchEndpointOnInitError(e)) {
        this.resetAfterInitFailure();

        if (await this.switchEndpointOnInitError(e, endpoint)) return;
      }

      // @ts-ignore — surface init failure so the pending connect() promise can reject
      this.emit('initError', e);
    }
  };

  /** @returns `true` if the client should give up */
  protected countInitFailure(endpoint?: string): boolean {
    if (!(this.provider instanceof WsProvider) || !this.provider.retryEnabled) return false;
    const { maxRetryAttempts } = this.provider;
    const failedBefore = this.#initFailedEndpoints.has(endpoint);
    this.#initFailedEndpoints.add(endpoint);
    this.#initFailures += 1;

    return maxRetryAttempts !== undefined ? this.#initFailures > maxRetryAttempts : !this.#initialized && failedBefore;
  }

  protected shouldSwitchEndpointOnInitError(e: any): boolean {
    // JSON-RPC v2 not supported is a terminal error, switching endpoint won't help
    // and DedotClient relies on it to fall back to legacy JSON-RPC
    if (e instanceof JsonRpcV2NotSupportedError) return false;

    return this.provider instanceof WsProvider && this.provider.retryEnabled;
  }

  /**
   * Drop whatever a failed initialization left behind, so the next attempt (on a different
   * endpoint) does not mistake a half-initialized client for an initialized one and skip
   * setting up metadata & subscriptions.
   */
  protected resetAfterInitFailure() {
    if (!this.#initialized) {
      // Never been ready: start over from scratch
      this.cleanUp();
    }
  }

  /**
   * Ask the provider to move on to a different endpoint after an initialization failure.
   *
   * With `maxRetryAttempts` set on the provider, that many consecutive failures are tolerated.
   * Without it, a client that has never been ready gives up once an endpoint fails for the
   * second time - by then the provider has been through every other endpoint. A client that
   * was ready before keeps switching, like the provider keeps reconnecting.
   *
   * The first switch is immediate and the following ones wait for the provider's retry delay,
   * so a failure that every endpoint reproduces does not turn into a tight reconnection loop.
   *
   * @returns `false` if the client gave up switching, the caller should surface the error
   */
  protected async switchEndpointOnInitError(e: any, endpoint?: string): Promise<boolean> {
    const provider = this.provider as WsProvider;
    const { retryDelayMs } = provider;
    const giveUp = this.countInitFailure(endpoint);

    if (giveUp) {
      console.error(`Failed to initialize the client after ${this.#initFailures} attempts, giving up.`);
      return false;
    }

    console.warn('Failed to initialize the client, switching to a different endpoint...', e);

    if (this.#initFailures > 1) {
      // The connection might drop on its own while waiting, in that case the provider is
      // already moving on and the client will initialize again on the next connection
      let dropped = false;
      // @ts-ignore
      const off = this.on('disconnected', () => {
        dropped = true;
      });

      await waitFor(retryDelayMs);
      off();

      if (dropped) return true;
    }

    provider.disconnect(true).catch(noop);
    return true;
  }

  protected onDisconnected = async () => {};

  protected async initialize(superseded: () => boolean) {
    await this.initializeLocalCache();
    await this.doInitialize(superseded);
  }

  protected async doInitialize(_superseded: () => boolean) {
    throw new Error('Unimplemented!');
  }

  protected async beforeDisconnect() {}

  protected async afterDisconnect() {
    this.cleanUp();
  }

  protected toSubstrateRuntimeVersion(runtimeVersion: RuntimeVersion): SubstrateRuntimeVersion {
    return {
      ...runtimeVersion,
      apis: runtimeVersion.apis.reduce(
        (o, [name, version]) => {
          o[name] = version;
          return o;
        },
        {} as Record<string, number>,
      ),
    };
  }

  protected startRuntimeUpgrade() {
    this._runtimeUpgrading = deferred<void>();
  }

  protected doneRuntimeUpgrade() {
    if (!this._runtimeUpgrading) return;

    const upgrading = this._runtimeUpgrading;
    this._runtimeUpgrading = undefined;
    upgrading.resolve();
  }

  protected async ensureRuntimeUpgraded() {
    if (!this._runtimeUpgrading) return;

    await this._runtimeUpgrading.promise;
  }

  protected async applyRuntimeUpgrade(
    runtimeVersion: SubstrateRuntimeVersion,
    block: BlockInfo,
    hash?: BlockHash,
  ): Promise<void> {
    const prevRuntimeVersion = this._runtimeVersion;
    if (!prevRuntimeVersion) return;

    // Check if the spec version has actually changed
    if (runtimeVersion.specVersion === prevRuntimeVersion.specVersion) {
      // If a previous attempt failed after starting the upgrade and the new runtime got applied
      // meanwhile (e.g: on reconnection), release callers of `getRuntimeVersion()` waiting for it
      this.doneRuntimeUpgrade();
      return;
    }

    // Keep the upgrade started by a failed attempt, callers of `getRuntimeVersion()` are waiting for it
    if (!this._runtimeUpgrading) this.startRuntimeUpgrade();

    // Fetch & set up metadata before committing `_runtimeVersion` so concurrent reconnects
    // (`onConnected`) and sync readers never observe uncommitted `runtimeVersion` paired with old metadata.
    const metadata = await this.fetchMetadata(hash, runtimeVersion);
    if (this._runtimeVersion === prevRuntimeVersion) await this.setupMetadata(metadata, runtimeVersion);

    // Still announce the upgrade if a reconnection applied this same runtime first
    if (this._runtimeVersion?.specVersion !== runtimeVersion.specVersion) return;

    // @ts-ignore
    this.emit('runtimeUpgraded', runtimeVersion, block);
  }

  /// --- Public APIs ---
  /**
   * @description Connect to blockchain node
   */
  async connect(): Promise<this> {
    this.#initFailures = 0;
    this.#initFailedEndpoints.clear();

    const [api, _] = await Promise.all([this.doConnect(), super.connect()]);

    return api;
  }

  /**
   * @description Disconnect to blockchain node
   */
  async disconnect() {
    // Saying goodbye to the node (e.g: unfollowing chainHead) needs a live connection. While the
    // provider is reconnecting, such a request would wait for a connection that might never come.
    if (this.provider.status === 'connected') {
      await this.beforeDisconnect().catch((e) => console.warn('Error before disconnecting', e));
    }

    await super.disconnect();
    await this.afterDisconnect();
  }

  get options(): ApiOptions {
    return this._options;
  }

  get metadata(): Metadata {
    return ensurePresence(this._metadata);
  }

  get registry(): PortableRegistry<ChainApi['types']> {
    return ensurePresence(this._registry);
  }

  get genesisHash(): Hash {
    return ensurePresence(this._genesisHash);
  }

  get runtimeVersion(): SubstrateRuntimeVersion {
    return ensurePresence(this._runtimeVersion);
  }

  async getRuntimeVersion(): Promise<SubstrateRuntimeVersion> {
    await this.ensureRuntimeUpgraded();
    return this.runtimeVersion;
  }

  get block(): BlockExplorer {
    throw new Error('Unimplemented!');
  }

  get consts(): ChainApi['consts'] {
    return newProxyChain({ executor: new ConstantExecutor(this) }) as ChainApi['consts'];
  }

  get errors(): ChainApi['errors'] {
    return newProxyChain({ executor: new ErrorExecutor(this) }) as ChainApi['errors'];
  }

  get events(): ChainApi['events'] {
    return newProxyChain({ executor: new EventExecutor(this) }) as ChainApi['events'];
  }

  get query(): ChainApi['query'] {
    throw new Error('Unimplemented!');
  }

  get view(): ChainApi['view'] {
    throw new Error('Unimplemented!');
  }

  get call(): ChainApi['call'] {
    return this.callAt();
  }

  // For internal use with caution
  protected callAt(hash?: BlockHash, runtimeVersion?: SubstrateRuntimeVersion): ChainApi['call'] {
    throw new Error('Unimplemented!');
  }

  get tx(): ChainApi['tx'] {
    throw new Error('Unimplemented!');
  }

  at<ChainApiAt extends GenericSubstrateApi = ChainApi>(hash: BlockHash): Promise<ISubstrateClientAt<ChainApiAt>> {
    throw new Error('Unimplemented!');
  }

  setSigner(signer?: InjectedSigner): void {
    this._options.signer = signer;
  }

  protected async internalQueryMulti(
    queries: { fn: GenericStorageQuery; args?: any[] }[],
    callback?: Callback<any[]>,
    blockHash?: BlockHash,
  ): Promise<any[] | Unsub> {
    // Extract keys from queries
    const keys = queries.map((q) => q.fn.rawKey(...(q.args || [])));

    const decodeValue = (query: GenericStorageQuery, rawValue?: StorageDataLike | null) => {
      // Get the QueryableStorage instance from the query function
      const entry = new QueryableStorage(this.registry, query.meta.pallet, query.meta.name);

      // Decode the value
      return entry.decodeValue(rawValue);
    };

    // If a callback is provided, set up a subscription
    if (callback) {
      return this.getStorageQuery().subscribe(keys, (results) => {
        callback(queries.map((q, i) => decodeValue(q.fn, results[keys[i]])));
      });
    } else {
      const results = await this.getStorageQuery().query(keys, blockHash);
      return queries.map((q, i) => decodeValue(q.fn, results[keys[i]]));
    }
  }

  /**
   * Query multiple storage items in a single call
   *
   * This method allows you to query multiple storage items in a single call or set up a subscription
   * to multiple storage items. It provides type safety for both the query functions and their results.
   *
   * @example
   * // One-time query with type-safe results
   * const [balance, blockNumber] = await client.queryMulti([
   *   { fn: client.query.system.account, args: [ALICE] },
   *   { fn: client.query.system.number, args: [] }
   * ]);
   * // balance will be typed as AccountInfo
   * // blockNumber will be typed as number
   *
   *
   * @template Fns Array of storage query functions
   * @param queries - Array of query specifications, each with a function and optional arguments
   * @param callback - Optional callback for subscription-based queries
   * @returns For one-time queries: Array of decoded values with proper types; For subscriptions: Unsubscribe function
   */
  queryMulti<Fns extends GenericStorageQuery[]>(
    queries: { [K in keyof Fns]: Query<Fns[K]> }, // prettier-end-here
  ): Promise<{ [K in keyof Fns]: QueryFnResult<Fns[K]> }>;
  queryMulti<Fns extends GenericStorageQuery[]>(
    queries: { [K in keyof Fns]: Query<Fns[K]> },
    callback: Callback<{ [K in keyof Fns]: QueryFnResult<Fns[K]> }>,
  ): Promise<Unsub>;
  async queryMulti(
    queries: { fn: GenericStorageQuery; args?: any[] }[],
    callback?: Callback<any[]>,
  ): Promise<any[] | Unsub> {
    // If a callback is provided, set up a subscription
    if (callback) {
      return this.internalQueryMulti(queries, callback);
    } else {
      return this.internalQueryMulti(queries);
    }
  }

  protected getStorageQuery(): BaseStorageQuery {
    throw new Error('Unimplemented!');
  }

  sendTx(
    tx: HexString | Extrinsic,
    callback?: Callback<ISubmittableResult<ChainApi['types']['EventRecord']>>,
  ): TxUnsub {
    throw new Error('Unimplemented!');
  }

  toTx(tx: HexString | Uint8Array | Extrinsic | IRuntimeTxCall): ChainSubmittableExtrinsic<ChainApi> {
    throw new Error('Unimplemented!');
  }

  get chainSpec(): IChainSpec {
    throw new Error('Unimplemented!');
  }

  on<Event extends Events = Events>(event: Event, handler: EventHandlerFn<Event>): () => void {
    return super.on(event, handler);
  }
}
