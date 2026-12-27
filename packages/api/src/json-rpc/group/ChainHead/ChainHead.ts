import { $Header, BlockHash, Header, Option } from '@dedot/codecs';
import {
  type JsonRpcSubscription,
  MaxRetryAttemptedError,
  NetworkDisconnectedError,
  WsProvider,
} from '@dedot/providers';
import type { AsyncMethod, Unsub } from '@dedot/types';
import type {
  ArchiveStorageResult,
  ChainHeadRuntimeVersion,
  FollowEvent,
  FollowOperationEvent,
  MethodResponse,
  OperationId,
  RuntimeEvent,
  StorageQuery,
  StorageResult,
} from '@dedot/types/json-rpc';
import { HashFn } from '@dedot/utils';
import {
  assert,
  AsyncQueue,
  deferred,
  Deferred,
  ensurePresence,
  HexString,
  noop,
  ThrottleQueue,
  waitFor,
  LRUCache,
} from '@dedot/utils';
import { detectHasherFromHeader } from '../../../client/utils.js';
import type { IJsonRpcClient } from '../../../types.js';
import { Archive } from '../Archive.js';
import { JsonRpcGroup, type JsonRpcGroupOptions } from '../JsonRpcGroup.js';
import { BlockUsage } from './BlockUsage.js';
import {
  ChainHeadBlockNotPinnedError,
  ChainHeadBlockPrunedError,
  ChainHeadError,
  ChainHeadLimitReachedError,
  ChainHeadOperationError,
  ChainHeadOperationInaccessibleError,
  ChainHeadStopError,
  RetryStrategy,
} from './error.js';

export type OperationHandler<T = any> = {
  operationId: OperationId;
  defer: Deferred<T>;
  storageResults?: Array<StorageResult>;
  hash: BlockHash; // block hash at which the operation is called
};

export type PendingRequest<T = any> = {
  method: string;
  params: any[];
  defer: Deferred<T>;
};

export type PinnedBlock = {
  hash: BlockHash;
  number: number;
  parent: BlockHash;
  runtime?: ChainHeadRuntimeVersion;
  runtimeUpgraded?: boolean;
};

export type ChainHeadEvent =
  | 'newBlock'
  | 'bestBlock' // new best block
  | 'finalizedBlock' // new best finalized block
  | 'bestChainChanged'; // new best chain, a fork happened

const MIN_FINALIZED_QUEUE_SIZE = 10; // finalized queue size
const CHAINHEAD_CACHE_CAPACITY = 256;
const CHAINHEAD_CACHE_TTL = 30_000; // 30 seconds

// Number of times to attempt re-following the chain head after a `stop` event
// before giving up and switching to a different endpoint (if possible)
const STOP_RECOVERY_MAX_ATTEMPTS = 3;
// Delay between re-follow attempts after a `stop` event
const STOP_RECOVERY_RETRY_DELAY_MS = 1_000;

// Internal signal: a stop recovery gave up because it is no longer in charge of the follow
class StopRecoveryAbortedError extends ChainHeadError {}

export class ChainHead extends JsonRpcGroup<ChainHeadEvent> {
  #unsub?: Unsub;
  #subscriptionId?: string;

  #handlers: Record<OperationId, OperationHandler>;
  #pendingOperations: Record<OperationId, FollowOperationEvent[]>;

  #pendingRequests: Map<string, PendingRequest> = new Map();
  #requestIdCounter: number = 0;

  #finalizedQueue: Array<BlockHash>;
  #pinnedBlocks: Record<BlockHash, PinnedBlock>;

  #bestHash?: BlockHash;
  #lastBestBlockNumber?: number; // Track last emitted best block number for gap detection
  #finalizedHash?: BlockHash; // best finalized hash
  #finalizedRuntime?: ChainHeadRuntimeVersion;
  #hasher?: HashFn; // detected hasher from block header
  #followResponseQueue: AsyncQueue;
  #retryQueue: AsyncQueue;
  #recovering?: Deferred<void>;
  #blockUsage: BlockUsage;
  #cache: LRUCache;
  #operationQueue: ThrottleQueue;
  #minQueueSize: number;
  /**
   * Archive instance used as fallback when ChainHead blocks are not pinned.
   *
   * When ChainHead operations fail with ChainHeadBlockNotPinnedError, the system
   * automatically attempts the same operation using the Archive API. This provides
   * seamless access to historical blockchain data even when blocks are no longer
   * maintained in the ChainHead's pinned block set.
   *
   * @private
   */
  #archive?: Archive;
  // Set while the provider reconnects after the connection dropped: operations wait for the
  // follow on the new connection, instead of using blocks pinned on the old one
  #reconnecting?: Deferred<void>;

  constructor(client: IJsonRpcClient<any>, options?: Partial<JsonRpcGroupOptions>) {
    super(client, { prefix: 'chainHead', supportedVersions: ['unstable', 'v1'], ...options });
    this.#handlers = {};
    this.#pendingOperations = {};
    this.#pinnedBlocks = {};
    this.#finalizedQueue = [];
    this.#followResponseQueue = new AsyncQueue();
    this.#retryQueue = new AsyncQueue();
    this.#blockUsage = new BlockUsage();
    this.#cache = new LRUCache(CHAINHEAD_CACHE_CAPACITY, CHAINHEAD_CACHE_TTL);
    // This helps us to not accidentally putting too much stress on the JSON-RPC server, especially smoldot/light-client
    this.#operationQueue = new ThrottleQueue(this.#__unsafe__isSmoldot() ? 25 : 250);
    this.#minQueueSize = MIN_FINALIZED_QUEUE_SIZE;

    this.client.provider.on('disconnected', this.#onProviderDisconnected);
    this.client.provider.on('error', this.#onProviderError);
  }

  // The provider gave up reconnecting: operations held for the reconnection fail instead
  #onProviderError = (error: unknown) => {
    if (error instanceof MaxRetryAttemptedError) this.abortReconnection();
  };

  /**
   * The connection dropped while following: the follow subscription and the pinned blocks are
   * gone with it. Hold operations until the client follows again on the new connection
   * (the `initialized` event), so they pick a block pinned there.
   */
  #onProviderDisconnected = () => {
    if (!this.#subscriptionId || this.#reconnecting) return;

    // Only worth waiting for when the provider is going to reconnect (e.g: WsProvider with retry)
    const { provider } = this.client;
    if ((provider as Partial<Pick<WsProvider, 'retryEnabled'>>).retryEnabled !== true) return;

    const reconnecting = deferred<void>();
    // Only has consumers when operations are waiting
    reconnecting.promise.catch(noop);

    this.#reconnecting = reconnecting;
    this.#recovering = reconnecting;
  };

  #rejectPendingHandlers(error: ChainHeadError) {
    this.#pendingOperations = {};
    Object.values(this.#handlers).forEach(({ defer, operationId }) => {
      defer.reject(error);
      delete this.#handlers[operationId];
    });
  }

  #reconnected() {
    const reconnecting = this.#reconnecting;
    if (!reconnecting) return;

    this.#reconnecting = undefined;
    if (this.#recovering === reconnecting) this.#recovering = undefined;
    reconnecting.resolve();

    // Operations that already received an operationId on the dead subscription will never
    // receive follow events on the new one; reject with ChainHeadStopError so they retry or fail cleanly.
    this.#rejectPendingHandlers(new ChainHeadStopError('ChainHead subscription reconnected!'));
  }

  /**
   * Fail the operations waiting for a reconnection, when the client goes away instead.
   * @internal
   */
  abortReconnection() {
    const error = new ChainHeadError('Disconnected while waiting for the connection to come back');
    this.#rejectPendingHandlers(error);

    const reconnecting = this.#reconnecting;
    if (!reconnecting) return;

    this.#reconnecting = undefined;
    if (this.#recovering === reconnecting) this.#recovering = undefined;
    reconnecting.reject(error);
  }

  /**
   * Attach an Archive instance as fallback for operations that fail due to unpinned blocks.
   * When a ChainHeadBlockNotPinnedError occurs, the operation will automatically fallback
   * to the Archive API to attempt to retrieve the data from historical blocks.
   *
   * @param archive - Archive instance to use as fallback
   * @returns this ChainHead instance for method chaining
   */
  withArchive(archive: Archive): this {
    this.#archive = archive;
    return this;
  }

  /**
   * Remove the Archive fallback, e.g: after reconnecting to a node that does not serve archive_*.
   * @internal
   */
  clearArchive(): this {
    this.#archive = undefined;
    return this;
  }

  /**
   * Override send() to track pending requests for retry on network disconnection
   */
  override async send<T = any>(method: string, ...params: any[]): Promise<T> {
    const requestId = `req_${++this.#requestIdCounter}`;
    const defer = deferred<T>();

    this.#pendingRequests.set(requestId, {
      method,
      params,
      defer,
    });

    try {
      const result = await super.send<T>(method, ...params);
      this.#pendingRequests.delete(requestId);
      defer.resolve(result);
      return result;
    } catch (error: any) {
      if (error instanceof NetworkDisconnectedError) {
        // Keep in pending for retry on re-follow - don't delete
        // Return the deferred promise that will be resolved on retry
        return defer.promise;
      }

      // Other errors: clean up and throw
      this.#pendingRequests.delete(requestId);
      throw error;
    }
  }

  async runtimeVersion(): Promise<ChainHeadRuntimeVersion> {
    await this.#ensureFollowed();

    return this.#finalizedRuntime!;
  }

  async bestRuntimeVersion(): Promise<ChainHeadRuntimeVersion> {
    await this.#ensureFollowed();

    return this.#findRuntimeAt(this.#bestHash!) || this.runtimeVersion();
  }

  async finalizedHash(): Promise<BlockHash> {
    await this.#ensureFollowed();

    return this.#finalizedHash!;
  }

  async bestHash(): Promise<BlockHash> {
    await this.#ensureFollowed();

    return this.#bestHash!;
  }

  async bestBlock(): Promise<PinnedBlock> {
    return this.findBlock(await this.bestHash())!;
  }

  async finalizedBlock(): Promise<PinnedBlock> {
    return this.findBlock(await this.finalizedHash())!;
  }

  /**
   * Returns the detected hasher for the chain
   * Returns undefined if detection failed (client should use default)
   */
  async hasher(): Promise<HashFn | undefined> {
    await this.#ensureFollowed();
    return this.#hasher;
  }

  findBlock(hash: BlockHash): PinnedBlock | undefined {
    return this.#pinnedBlocks[hash];
  }

  #findBlocksByNumber(blockNumber: number): PinnedBlock[] {
    return Object.values(this.#pinnedBlocks).filter((block) => block.number === blockNumber);
  }

  isPinned(hash: BlockHash): boolean {
    return !!this.findBlock(hash);
  }

  /**
   * chainHead_unfollow
   */
  async unfollow(): Promise<void> {
    await this.#ensureFollowed();

    this.#unsub && (await this.#unsub());

    this.#cleanUp();
  }

  /**
   * chainHead_follow
   */
  async follow(force?: boolean): Promise<void> {
    if (!force) {
      assert(!this.#subscriptionId, 'Already followed chain head. Please unfollow first.');
    }

    return this.#doFollow();
  }

  async #doFollow(): Promise<void> {
    const defer = deferred<void>();
    let superseded = false;

    try {
      this.#unsub && this.#unsub().catch(noop); // ensure unfollowed

      const SIGNAL_THRESHOLD = this.#__unsafe__isSmoldot() ? 2 : 1;
      let signals = 0;

      // Follow has its own recovery path and takes a boolean, not a subscription ID.
      // Keep it out of the generic request-retry queue, which rewrites the first argument.
      this.#unsub = await super.send('follow', true, (event: FollowEvent, subscription: JsonRpcSubscription) => {
        this.#followResponseQueue
          .enqueue(async () => {
            await this.#onFollowEvent(event, subscription);

            if (event.event === 'stop') {
              superseded = true;
              // A stop before initialized is not a successful follow. Wait for its replacement.
              this.#recovering!.promise.then(defer.resolve, defer.reject);
              return;
            }

            if (signals >= SIGNAL_THRESHOLD) return;
            signals += 1;

            // Sometime smoldot send a `stop` event right after `initialized`
            // So requests sending between `initialized` and `stop` will be on pruned hashes -> throwing out errors
            // Here we make sure to receive at least the first 2 signals to resolve
            if (signals >= SIGNAL_THRESHOLD) {
              defer.resolve();
            }
          })
          .catch(console.error); // print this out for logging purpose
      });
    } catch (e: any) {
      defer.reject(e);
    }

    // Wait for follow to complete, then retry pending requests
    await defer.promise;

    // Only the replacement follow may drain pending requests after an early stop.
    if (!superseded && this.#pendingRequests.size > 0) {
      this.#retryPendingRequests();
    }
  }

  /**
   * Attempt to re-follow the chain head with a bounded number of retries.
   * Used to recover from a `stop` event - transient failures get a few chances
   * before we give up and let the caller escalate (e.g. switch endpoint).
   *
   * The recovery is abandoned (throwing a `StopRecoveryAbortedError`) as soon as it is no longer
   * the one in charge: either the connection dropped (the provider is reconnecting and the client
   * re-follows on the new connection itself), or a newer `stop` event started its own recovery.
   * Retrying past that point would race with the other follow, and escalating would kick a
   * connection that this recovery knows nothing about.
   */
  async #reFollow(recovering: Deferred<void>, maxAttempts: number = STOP_RECOVERY_MAX_ATTEMPTS): Promise<void> {
    let lastError: any;

    let disconnected = false;
    const off = this.client.provider.on('disconnected', () => {
      disconnected = true;
    });
    const abandoned = () => disconnected || this.#recovering !== recovering;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await this.#doFollow();
          return;
        } catch (e: any) {
          lastError = e;
          if (abandoned()) break;

          console.error(`ChainHead re-follow attempt ${attempt}/${maxAttempts} failed`, e);

          if (attempt < maxAttempts) {
            await waitFor(STOP_RECOVERY_RETRY_DELAY_MS);
            if (abandoned()) break;
          }
        }
      }
    } finally {
      off();
    }

    if (abandoned()) {
      throw new StopRecoveryAbortedError('ChainHead stop recovery was abandoned');
    }

    throw lastError ?? new ChainHeadError('Cannot recover from stop event!');
  }

  /**
   * Escalate an unrecoverable `stop` event by switching to a different endpoint.
   * Only effective when backed by a WsProvider with retry enabled - the provider
   * will reconnect to a different endpoint and the client will re-initialize there.
   */
  protected switchEndpoint(): void {
    const provider = this.client.provider;

    if (provider instanceof WsProvider && provider.retryEnabled) {
      console.warn('Cannot recover ChainHead after a stop event, switching to a different endpoint...');
      provider.disconnect(true).catch(noop);
    }
  }

  /**
   * Retry pending requests that were queued during network disconnection
   */
  #retryPendingRequests() {
    const pending = Array.from(this.#pendingRequests.entries());

    for (const [requestId, request] of pending) {
      const { method, params, defer } = request;

      // Update subscription ID with the new one (first param for all ChainHead RPC methods)
      const updatedParams = [...params];
      if (updatedParams.length > 0) {
        updatedParams[0] = this.#subscriptionId;
      }

      // Retry the request with new subscriptionId
      super
        .send(method, ...updatedParams)
        .then((result) => {
          defer.resolve(result);
          this.#pendingRequests.delete(requestId);
        })
        .catch((error) => {
          if (!(error instanceof NetworkDisconnectedError)) {
            // Real error, reject and clean up
            defer.reject(error);
            this.#pendingRequests.delete(requestId);
          }
          // If NetworkDisconnectedError again, keep in pending for next retry
        });
    }
  }

  #onFollowEvent = async (result: FollowEvent, subscription?: JsonRpcSubscription) => {
    switch (result.event) {
      case 'initialized': {
        const { finalizedBlockHashes = [], finalizedBlockHash, finalizedBlockRuntime } = result;
        if (finalizedBlockHash) finalizedBlockHashes.push(finalizedBlockHash);
        const lastFinalizedHash = this.#finalizedHash;
        const prevPinnedBlocks = this.#pinnedBlocks;

        // Initialize subscription state
        this.#subscriptionId = subscription!.subscriptionId;
        this.#finalizedQueue = finalizedBlockHashes;
        if (finalizedBlockHashes.length > MIN_FINALIZED_QUEUE_SIZE) {
          this.#minQueueSize = finalizedBlockHashes.length;
        }

        this.#finalizedRuntime = this.#extractRuntime(finalizedBlockRuntime)!;
        assert(this.#finalizedRuntime, 'Invalid finalized runtime');

        // Build initial pinned blocks
        this.#finalizedHash = finalizedBlockHashes.at(-1);
        this.#pinnedBlocks = this.#buildInitialPinnedBlocks(finalizedBlockHashes, this.#finalizedRuntime);

        if (!this.#bestHash || (this.#bestHash && !this.findBlock(this.#bestHash))) {
          this.#bestHash = this.#finalizedHash;
          this.#lastBestBlockNumber = undefined; // Reset to avoid stale gap detection after recovery
        }

        // Following again after the connection dropped: operations held meanwhile can go on,
        // on blocks pinned by this follow
        this.#reconnected();

        await this.#updateBlockNumbersAndParents(finalizedBlockHashes, prevPinnedBlocks);

        // Handle first initialization or reconnection
        if (!lastFinalizedHash) {
          // Initialization must not wait on the recovery promise that it is completing.
          this.emit('finalizedBlock', this.findBlock(this.#finalizedHash!)!);
        } else {
          await this.#handleMissingBlocks(finalizedBlockHashes, lastFinalizedHash, prevPinnedBlocks);
        }

        break;
      }
      case 'newBlock': {
        const { blockHash: hash, parentBlockHash: parent, newRuntime } = result;
        const runtime = this.#extractRuntime(newRuntime);

        const parentBlock = this.findBlock(parent)!;
        if (!parentBlock) {
          console.warn(`Parent block not found for new block ${hash}`);
          return;
        }

        this.#pinnedBlocks[hash] = {
          hash,
          parent,
          // if the runtime is not provided, we'll find it from the parent block
          runtime: runtime || this.#findRuntimeAt(parent),
          number: parentBlock.number + 1,
          runtimeUpgraded: !!runtime,
        };

        this.emit('newBlock', this.#pinnedBlocks[hash]);
        break;
      }
      case 'bestBlockChanged': {
        const { bestBlockHash } = result;
        const currentBestBlock = this.findBlock(this.#bestHash!)!;
        const newBestBlock = this.findBlock(bestBlockHash);

        if (!newBestBlock) return;
        if (currentBestBlock.hash === newBestBlock.hash) return;

        // Detect and fill gaps before updating best hash
        if (this.#lastBestBlockNumber !== undefined) {
          this.#fillBestBlockGaps(this.#lastBestBlockNumber, newBestBlock.number);
        }

        const bestChainChanged = !this.#onTheSameChain(currentBestBlock, newBestBlock);
        this.#bestHash = bestBlockHash;
        this.#lastBestBlockNumber = newBestBlock.number; // Update tracking

        this.emit('bestBlock', newBestBlock, bestChainChanged);
        if (bestChainChanged) this.emit('bestChainChanged', newBestBlock);
        break;
      }
      case 'finalized': {
        const { finalizedBlockHashes, prunedBlockHashes } = result;

        const currentFinalizedNumber = this.findBlock(this.#finalizedHash!)!.number;

        for (const hash of finalizedBlockHashes) {
          const block = this.findBlock(hash);

          // Skip if block not found OR blocks that are already finalized (block number <= previous finalized number)
          if (!block || block.number <= currentFinalizedNumber) {
            continue;
          }

          this.#finalizedHash = hash;

          const finalizedRuntime = this.#findRuntimeAt(hash);
          if (finalizedRuntime) {
            this.#finalizedRuntime = finalizedRuntime;
          }

          this.emit('finalizedBlock', block);
        }

        // push new finalized hashes into the queue, we'll adjust the size later if needed
        finalizedBlockHashes.forEach((hash) => {
          if (this.#finalizedQueue.includes(hash)) return;
          this.#finalizedQueue.push(hash);
        });

        const currentFinalizedBlock = this.findBlock(this.#finalizedHash!)!;

        // TODO account for operations that haven't received its operationId yet
        Object.values(this.#handlers).forEach(({ defer, hash, operationId }) => {
          if (prunedBlockHashes.includes(hash)) {
            defer.reject(new ChainHeadBlockPrunedError());
            this.stopOperation(operationId).catch(noop);
            delete this.#handlers[operationId];
          }
        });

        const pinnedHashes = Object.keys(this.#pinnedBlocks) as BlockHash[];
        const hashesToUnpin = new Set(prunedBlockHashes.filter((hash) => pinnedHashes.includes(hash)));

        // Unpin the oldest finalized pinned blocks to maintain the queue size
        if (this.#finalizedQueue.length > this.#minQueueSize) {
          const finalizedQueue = this.#finalizedQueue.slice();
          const numOfItemsToUnpin = finalizedQueue.length - this.#minQueueSize;
          const queuedHashesToUnpin = finalizedQueue.splice(0, numOfItemsToUnpin);

          queuedHashesToUnpin.forEach((hash) => {
            // if the block is being used, we'll keep it pinned
            // and recheck it later in the next finalized event
            if (this.#blockUsage.usage(hash) > 0) {
              finalizedQueue.unshift(hash);
            } else {
              hashesToUnpin.add(hash);
            }
          });

          this.#finalizedQueue = finalizedQueue;
        }

        // Unpin all obsolete blocks with blockNumber < the latest finalized block number
        // & not a finalized block & is not in use
        pinnedHashes.forEach((hash) => {
          if (this.#blockUsage.usage(hash) > 0) return;
          if (this.#finalizedQueue.includes(hash)) return;
          if (this.findBlock(hash)!.number > currentFinalizedBlock.number) return;

          hashesToUnpin.add(hash);
        });

        hashesToUnpin.forEach((hash) => {
          if (!this.isPinned(hash)) return;
          delete this.#pinnedBlocks[hash];

          // Clear cache entries related to the pruned block
          // Filter and remove only cache entries for this specific block
          this.#cache
            .keys()
            .filter((key) => key.startsWith(`${hash}::`))
            .forEach((key) => this.#cache.delete(key));
        });

        this.unpin([...hashesToUnpin]).catch(noop);
        break;
      }
      case 'stop': {
        // 1. First thing, set up the #recovering promise
        // So any requests/operations coming to the chainHead should be put on waiting
        // for the #recovering promise to resolve
        const recovering = deferred<void>();
        this.#recovering = recovering;
        // Guard against an unhandled rejection: on recovery failure this promise is
        // rejected, but it only has a consumer when an operation is in flight (#ensureFollowed).
        // The no-op handler is harmless for real awaiters, who still receive the rejection.
        recovering.promise.catch(noop);

        // 2. Attempt to re-follow the chainHead (with bounded retries)
        this.#reFollow(recovering)
          .then(() => {
            // 3. Resolve the recovering promise
            // This means to continue all pending requests while the chainHead started recovering mode at step 1.
            recovering.resolve();

            // 4. Recover stale operations
            // 4.1. Operations that's going on & waiting to receiving its operationId
            //     will eventually get an `limitedReached` error for using a stale followSubscriptionId
            //     these operation will automatically be recovered via the #retryQueue
            //     after the chainHead is re-followed & the #recovering promise is resolved
            // 4.2. Operations that's already received an operationId, is waiting for its response
            //     will not receive any data, we'll throw a ChainHeadStopError to trigger retrying via the #retryQueue
            this.#rejectPendingHandlers(new ChainHeadStopError('ChainHead subscription stopped!'));
          })
          .catch((e: any) => {
            console.error(e);
            recovering.reject(new ChainHeadError('Cannot recover from stop event!'));

            this.#rejectPendingHandlers(new ChainHeadError('Cannot recover from stop event!'));

            // Re-follow exhausted all attempts on the current endpoint;
            // escalate by switching to a different endpoint (if supported).
            // An abandoned recovery must not escalate: the connection it was working on is
            // already gone, or a newer recovery owns the decision.
            if (!(e instanceof StopRecoveryAbortedError)) {
              this.switchEndpoint();
            }
          })
          .finally(() => {
            // cleaning up
            waitFor().then(() => {
              if (this.#recovering === recovering) {
                this.#recovering = undefined;
              }
            });
          });
        break;
      }
      case 'operationBodyDone': {
        this.#handleOperationResponse(result, ({ defer }) => {
          defer.resolve(result.value);
        });
        break;
      }
      case 'operationCallDone': {
        this.#handleOperationResponse(result, ({ defer }) => {
          defer.resolve(result.output);
        });
        break;
      }
      case 'operationStorageItems': {
        this.#handleOperationResponse(
          result,
          (handler) => {
            if (!handler.storageResults) handler.storageResults = [];
            handler.storageResults.push(...result.items);
          },
          false,
        );
        break;
      }
      case 'operationStorageDone': {
        this.#handleOperationResponse(result, ({ defer, storageResults }) => {
          defer.resolve(storageResults || []);
        });
        break;
      }
      case 'operationError': {
        this.#handleOperationResponse(result, ({ defer }) => {
          defer.reject(new ChainHeadOperationError(result.error));
        });
        break;
      }
      case 'operationInaccessible': {
        this.#handleOperationResponse(result, ({ defer }) => {
          defer.reject(new ChainHeadOperationInaccessibleError('Operation Inaccessible'));
        });
        break;
      }
      case 'operationWaitingForContinue': {
        this.continue(result.operationId).catch(noop);
        break;
      }
    }
  };

  #findRuntimeAt(at: BlockHash): ChainHeadRuntimeVersion | undefined {
    const block = this.findBlock(at);

    if (!block) return undefined;

    const runtime = block.runtime;
    if (runtime) return runtime;

    if (this.#finalizedQueue.includes(at)) return;

    return this.#findRuntimeAt(block.parent!);
  }

  #hasRuntimeUpgrade(header: Header): boolean {
    return header.digest.logs.some((log) => log.type === 'RuntimeEnvironmentUpdated');
  }

  #buildInitialPinnedBlocks(
    finalizedBlockHashes: BlockHash[],
    runtime: ChainHeadRuntimeVersion,
  ): Record<BlockHash, PinnedBlock> {
    return finalizedBlockHashes.reduce(
      (o, hash, idx, arr) => {
        o[hash] = { hash, parent: arr[idx - 1], number: idx };

        // assign finalized runtime to the current finalized block
        if (idx === finalizedBlockHashes.length - 1) {
          o[hash]['runtime'] = runtime;
        }

        return o;
      },
      {} as Record<BlockHash, PinnedBlock>,
    );
  }

  async #fetchInitializationHeaders(
    finalizedBlockHashes: BlockHash[],
    prevPinnedBlocks: Record<BlockHash, PinnedBlock>,
  ): Promise<{
    startingHeader: { number: number; parent: BlockHash };
    finalizedHeader: Header;
  }> {
    const fetchStartingHeader = async () => {
      const startingBlockHash = finalizedBlockHashes[0];
      const existing = prevPinnedBlocks[startingBlockHash];
      if (existing) {
        return {
          number: existing.number,
          parent: existing.parent,
        };
      } else {
        const header = $Header.tryDecode(await this.#getHeader(startingBlockHash));
        return {
          number: header.number,
          parent: header.parentHash,
        };
      }
    };

    const [startingBlock, finalizedHeader] = await Promise.all([
      fetchStartingHeader(),
      $Header.tryDecode(await this.#getHeader(this.#finalizedHash!)),
    ]);

    return { startingHeader: startingBlock, finalizedHeader };
  }

  async #updateBlockNumbersAndParents(
    finalizedBlockHashes: BlockHash[],
    prevPinnedBlocks: Record<BlockHash, PinnedBlock>,
  ) {
    // Fetch headers and update block metadata
    const { startingHeader, finalizedHeader } = await this.#fetchInitializationHeaders(
      finalizedBlockHashes,
      prevPinnedBlocks,
    );

    // Detect hasher using the finalized header we just fetched
    this.#hasher = detectHasherFromHeader(finalizedHeader, this.#finalizedHash!);

    Object.values(this.#pinnedBlocks).forEach((b, idx) => {
      b.number += startingHeader.number;
      if (idx === 0) {
        b.parent = startingHeader.parent;
      }
    });

    this.#pinnedBlocks[this.#finalizedHash!].runtimeUpgraded = this.#hasRuntimeUpgrade(finalizedHeader);
  }

  async #fetchAndApplyRuntimeUpgrades(missingHashes: BlockHash[], prevPinnedBlocks: Record<BlockHash, PinnedBlock>) {
    const blocksNeedingHeaders: BlockHash[] = [];

    for (const hash of missingHashes) {
      const prevBlock = prevPinnedBlocks[hash];
      const currentBlock = this.#pinnedBlocks[hash];

      if (prevBlock?.runtimeUpgraded !== undefined) {
        // Reuse existing runtime info from prevPinnedBlocks
        currentBlock.runtimeUpgraded = prevBlock.runtimeUpgraded;
      } else {
        // Need to fetch header for this block
        blocksNeedingHeaders.push(hash);
      }
    }

    if (blocksNeedingHeaders.length === 0) return;

    const headers = await Promise.all(
      blocksNeedingHeaders.map(async (hash) => ({
        hash,
        header: $Header.tryDecode(await this.#getHeader(hash)),
      })),
    );

    // Set runtimeUpgraded flag based on digest check
    for (const { hash, header } of headers) {
      const block = this.#pinnedBlocks[hash];
      if (block) {
        block.runtimeUpgraded = this.#hasRuntimeUpgrade(header);
      }
    }
  }

  async #handleMissingBlocks(
    finalizedBlockHashes: BlockHash[],
    lastFinalizedHash: BlockHash,
    prevPinnedBlocks: Record<BlockHash, PinnedBlock>,
  ): Promise<void> {
    const lastFinalizedIndex = finalizedBlockHashes.indexOf(lastFinalizedHash as HexString);

    if (lastFinalizedIndex !== -1 && lastFinalizedIndex < finalizedBlockHashes.length - 1) {
      // Get missing block hashes that occurred during disconnection
      const missingHashes = finalizedBlockHashes.slice(lastFinalizedIndex + 1);

      // Identify blocks needing header fetch vs those with cached runtime info
      await this.#fetchAndApplyRuntimeUpgrades(missingHashes, prevPinnedBlocks);

      // Emit all missing finalized blocks with proper runtime info
      for (const hash of missingHashes) {
        const block = this.#pinnedBlocks[hash];
        if (block) {
          this.emit('finalizedBlock', block);
        }
      }
    }
  }

  #onTheSameChain(b1: PinnedBlock | undefined, b2: PinnedBlock | undefined): boolean {
    if (!b1 || !b2) return false;

    if (b1.number === b2.number) {
      return b1.hash === b2.hash;
    } else if (b1.number < b2.number) {
      return this.#onTheSameChain(b1, this.findBlock(b2.parent));
    } else {
      return this.#onTheSameChain(this.findBlock(b1.parent), b2);
    }
  }

  /**
   * Detect and emit missing best blocks from pinned blocks
   * Called when bestBlockChanged event detects a gap
   */
  #fillBestBlockGaps(lastNumber: number, currentNumber: number): void {
    // No gap if current is next sequential block
    if (currentNumber <= lastNumber + 1) {
      return;
    }

    // Emit missing blocks from pinned blocks
    for (let num = lastNumber + 1; num < currentNumber; num++) {
      const blocks = this.#findBlocksByNumber(num);
      for (let idx = 0; idx < blocks.length; idx++) {
        this.emit('bestBlock', blocks[idx], idx >= 1);
      }
    }
  }

  /**
   * Whether an operation on the best block failed because that block is gone: pruned, or not
   * pinned by the follow subscription anymore (after a stop or a reconnect, the new follow pins
   * other blocks). An operation that did not ask for a specific block runs again on the new best.
   */
  #bestBlockMovedOn(e: unknown): boolean {
    return e instanceof ChainHeadBlockPrunedError || e instanceof ChainHeadBlockNotPinnedError;
  }

  #ensurePinnedHash(hash?: BlockHash): BlockHash {
    if (hash) {
      if (this.isPinned(hash)) {
        return hash;
      } else {
        throw new ChainHeadBlockNotPinnedError(`Block hash ${hash} is not pinned`, hash);
      }
    }

    return ensurePresence(this.#bestHash || this.#finalizedHash);
  }

  /**
   * Executes a ChainHead operation with automatic Archive fallback.
   *
   * This method first attempts the primary ChainHead operation. If it fails with
   * ChainHeadBlockNotPinnedError (indicating the block is no longer pinned), and
   * an Archive instance is available, it automatically retries the operation using
   * the Archive API.
   *
   * @param operation - Primary ChainHead operation to attempt
   * @param fallback - Archive operation to fallback to
   * @param hash - Block hash being accessed (for logging)
   * @returns Result from either ChainHead or Archive operation
   * @throws Original error if not a pinning error or no Archive available
   * @private
   */
  async #tryWithArchive<T>(
    operation: () => Promise<T>,
    fallback: (archive: Archive, hash: BlockHash) => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ChainHeadBlockNotPinnedError && this.#archive) {
        const errorHash = error.hash;
        return await fallback(this.#archive, errorHash);
      }

      throw error;
    }
  }

  #getOperationHandler(result: FollowOperationEvent): OperationHandler | undefined {
    const handler = this.#handlers[result.operationId];
    if (handler) return handler;

    // Register pending operations
    if (!this.#pendingOperations[result.operationId]) {
      this.#pendingOperations[result.operationId] = [];
    }

    this.#pendingOperations[result.operationId].push(result);
  }

  #handleOperationResponse(
    result: FollowOperationEvent,
    handle: (handler: OperationHandler) => void,
    cleanUp: boolean = true,
  ) {
    const handler = this.#getOperationHandler(result);
    if (!handler) return;

    handle(handler);

    if (cleanUp) {
      this.#cleanUpOperation(result.operationId);
    }
  }

  #extractRuntime(runtimeEvent: RuntimeEvent | null) {
    if (!runtimeEvent) return;

    if (runtimeEvent.type == 'valid') {
      const newRuntimeVersion = runtimeEvent.spec;

      // fix inconsistent type of returned apis
      // in some network endpoints this newRuntimeVersion.apis is an array (maybe using an old version of the sdk)
      // here we convert it to a map format for consistency.
      if (Array.isArray(newRuntimeVersion.apis)) {
        newRuntimeVersion.apis = newRuntimeVersion.apis.reduce(
          (o, [name, version]) => {
            o[name] = version;
            return o;
          },
          {} as Record<string, number>,
        );
      }

      return newRuntimeVersion;
    }

    // If the runtime is invalid,
    // we safely return an undefined runtime for now
    console.error(runtimeEvent.error);
  }

  #cleanUp() {
    this.off('newBlock');
    this.off('bestBlock');
    this.off('finalizedBlock');

    this.#subscriptionId = undefined;
    this.#unsub = undefined;
    this.#handlers = {};
    this.#pendingOperations = {};
    this.#pendingRequests.clear();

    this.#pinnedBlocks = {};
    this.#bestHash = undefined;
    this.#lastBestBlockNumber = undefined;
    this.#finalizedHash = undefined;
    this.#finalizedRuntime = undefined;
    this.#followResponseQueue.clear();
    this.#retryQueue.clear();
    this.#blockUsage.clear();
    this.clearCache();
    this.#operationQueue.cancel();
    this.#hasher = undefined;
  }

  async #ensureFollowed(): Promise<void> {
    if (this.#recovering) {
      await this.#recovering.promise;
    }

    assert(this.#subscriptionId, 'Please call the .follow() method before invoking any other methods in this group.');
  }

  #cleanUpOperation(operationId: OperationId) {
    delete this.#handlers[operationId];
    this.stopOperation(operationId).catch(noop);
  }

  async #performOperationWithRetry<T = any>(operation: () => Promise<T>, hash: BlockHash): Promise<T> {
    try {
      this.#blockUsage.use(hash);

      return await operation();
    } catch (e) {
      if (e instanceof ChainHeadError && e.retryStrategy) {
        return await this.#retryOperation(e.retryStrategy, operation);
      }

      throw e;
    } finally {
      this.#blockUsage.release(hash);
    }
  }

  async #retryOperation(strategy: RetryStrategy, retry: AsyncMethod): Promise<any> {
    try {
      return await new Promise((resolve, reject) => {
        if (strategy === RetryStrategy.NOW) {
          retry().then(resolve).catch(reject);
        } else if (strategy === RetryStrategy.QUEUED) {
          this.#retryQueue.enqueue(retry).then(resolve).catch(reject);
        } else {
          throw new Error('Invalid retry strategy');
        }
      });
    } catch (e: any) {
      // retry again until success, TODO we might need to limit the number of retries
      if (e instanceof ChainHeadError && e.retryStrategy) {
        return await this.#retryOperation(e.retryStrategy, retry);
      }

      throw e;
    }
  }

  #awaitOperation<T = any>(resp: MethodResponse, hash: BlockHash): Promise<T> {
    if (resp.result === 'limitReached') {
      throw new ChainHeadLimitReachedError('Limit reached');
    }

    const defer = deferred<T>();

    this.#handlers[resp.operationId] = {
      operationId: resp.operationId,
      defer,
      hash,
    };

    // Resolve pending operations
    if (this.#pendingOperations[resp.operationId]) {
      this.#pendingOperations[resp.operationId].forEach((one) => {
        this.#onFollowEvent(one);
      });

      delete this.#pendingOperations[resp.operationId];
    }

    return defer.promise;
  }

  /**
   * chainHead_body
   */
  async body(at?: BlockHash): Promise<Array<HexString>> {
    await this.#ensureFollowed();
    const shouldRetryOnPrunedBlock = !at;

    const operation = async (): Promise<Array<HexString>> => {
      const atHash = this.#ensurePinnedHash(at);
      const cacheKey = `${atHash}::body`;
      const cached = this.#cache.get<any>(cacheKey);
      if (cached) {
        return cached;
      }

      const bodyOperation = async (): Promise<Array<HexString>> => {
        await this.#ensureFollowed();
        const hash = this.#ensurePinnedHash(atHash);

        const resp: MethodResponse = await this.send('body', this.#subscriptionId, hash);
        return this.#awaitOperation(resp, hash);
      };

      try {
        this.#blockUsage.use(atHash);

        const resp = await this.#operationQueue.add(() => this.#performOperationWithRetry(bodyOperation, atHash));
        this.#cache.set(cacheKey, resp);
        return resp;
      } finally {
        this.#blockUsage.release(atHash);
      }
    };

    const fallback = async (archive: Archive, hash: BlockHash): Promise<Array<HexString>> => {
      const result = await archive.body(hash);
      if (result === undefined) {
        throw new ChainHeadOperationError(`Block ${hash} not found in Archive`);
      }
      return result;
    };

    try {
      return await this.#tryWithArchive(operation, fallback);
    } catch (e: any) {
      if (shouldRetryOnPrunedBlock && this.#bestBlockMovedOn(e)) {
        return this.body();
      }

      throw e;
    }
  }

  /**
   * chainHead_call
   */
  async call(func: string, params: HexString = '0x', at?: BlockHash): Promise<HexString> {
    await this.#ensureFollowed();
    const shouldRetryOnPrunedBlock = !at;

    const operation = async (): Promise<HexString> => {
      const atHash = this.#ensurePinnedHash(at);
      const cacheKey = `${atHash}::call::${func}::${params}`;
      const cached = this.#cache.get<any>(cacheKey);
      if (cached) {
        return cached;
      }

      const callOperation = async (): Promise<HexString> => {
        await this.#ensureFollowed();
        const hash = this.#ensurePinnedHash(atHash);

        const resp: MethodResponse = await this.send('call', this.#subscriptionId, hash, func, params);
        return this.#awaitOperation(resp, hash);
      };

      try {
        this.#blockUsage.use(atHash);

        const resp = await this.#operationQueue.add(() => this.#performOperationWithRetry(callOperation, atHash));
        this.#cache.set(cacheKey, resp);
        return resp;
      } finally {
        this.#blockUsage.release(atHash);
      }
    };

    const fallback = (archive: Archive, hash: BlockHash) => archive.call(func, params, hash);

    try {
      return await this.#tryWithArchive(operation, fallback);
    } catch (e: any) {
      if (shouldRetryOnPrunedBlock && this.#bestBlockMovedOn(e)) {
        return this.call(func, params);
      }

      throw e;
    }
  }

  /**
   * chainHead_header
   */
  async header(at?: BlockHash): Promise<Option<HexString>> {
    await this.#ensureFollowed();

    const operation = async (): Promise<Option<HexString>> => {
      const hash = this.#ensurePinnedHash(at);
      const cacheKey = `${hash}::header`;

      const cached = this.#cache.get<any>(cacheKey);
      if (cached) {
        return cached;
      }

      const resp = await this.#getHeader(hash);
      this.#cache.set(cacheKey, resp);
      return resp;
    };

    const fallback = (archive: Archive, errorHash: BlockHash) => archive.header(errorHash);

    return await this.#tryWithArchive(operation, fallback);
  }

  async #getHeader(at: BlockHash): Promise<Option<HexString>> {
    return await this.send('header', this.#subscriptionId, at);
  }

  /**
   * chainHead_storage
   */
  async storage(items: Array<StorageQuery>, childTrie?: string | null, at?: BlockHash): Promise<Array<StorageResult>> {
    await this.#ensureFollowed();
    const shouldRetryOnPrunedBlock = !at;

    const operation = async (): Promise<Array<StorageResult>> => {
      const hash = this.#ensurePinnedHash(at);
      try {
        // JSON.stringify(items) might get big, we probably should do a twox hashing in such case
        const cacheKey = `${hash}::storage::${JSON.stringify(items)}::${childTrie ?? null}`;
        const cached = this.#cache.get<Array<StorageResult>>(cacheKey);
        if (cached) {
          return cached;
        }

        this.#blockUsage.use(hash);

        let results: Array<StorageResult> = [];

        if (this.#__unsafe__isSmoldot()) {
          const fetchItem = async (item: StorageQuery): Promise<StorageResult[]> => {
            const [batch, newDiscardedItems] = await this.#getStorage([item], childTrie ?? null, hash);

            if (newDiscardedItems.length > 0) {
              return fetchItem(item);
            }

            return batch;
          };

          results = (await Promise.all(items.map((one) => fetchItem(one)))).flat();
        } else {
          let queryItems = items;
          while (queryItems.length > 0) {
            const [newBatch, newDiscardedItems] = await this.#getStorage(queryItems, childTrie ?? null, hash);
            results = results.concat(newBatch);
            queryItems = newDiscardedItems;
          }
        }

        this.#cache.set(cacheKey, results);
        return results;
      } finally {
        this.#blockUsage.release(hash);
      }
    };

    const fallback = (archive: Archive, hash: BlockHash): Promise<ArchiveStorageResult> => {
      return archive.storage(items, childTrie as HexString | null, hash);
    };

    try {
      return await this.#tryWithArchive(operation, fallback);
    } catch (e) {
      if (shouldRetryOnPrunedBlock && this.#bestBlockMovedOn(e)) {
        return await this.storage(items, childTrie);
      }

      throw e;
    }
  }

  async #getStorage(
    items: Array<StorageQuery>,
    childTrie: string | null,
    at: BlockHash,
  ): Promise<[fetchedResults: Array<StorageResult>, discardedItems: Array<StorageQuery>]> {
    const operation = () => this.#getStorageOperation(items, childTrie, this.#ensurePinnedHash(at));

    try {
      this.#blockUsage.use(at);

      return await this.#operationQueue.add(() => this.#performOperationWithRetry(operation, at));
    } finally {
      this.#blockUsage.release(at);
    }
  }

  async #getStorageOperation(
    items: Array<StorageQuery>,
    childTrie: string | null,
    at: BlockHash,
  ): Promise<[fetchedResults: Array<StorageResult>, discardedItems: Array<StorageQuery>]> {
    await this.#ensureFollowed();

    const resp: MethodResponse = await this.send('storage', this.#subscriptionId, at, items, childTrie);

    let discardedItems: Array<StorageQuery> = [];
    if (resp.result === 'started' && resp.discardedItems && resp.discardedItems > 0) {
      discardedItems = items.slice(items.length - resp.discardedItems);
    }

    return [await this.#awaitOperation(resp, at), discardedItems];
  }

  /**
   * chainHead_stopOperation
   * @protected
   */
  protected async stopOperation(operationId: OperationId): Promise<void> {
    await this.#ensureFollowed();

    await this.send('stopOperation', this.#subscriptionId, operationId);
  }

  /**
   * chainHead_continue
   * @protected
   */
  protected async continue(operationId: OperationId): Promise<void> {
    await this.#ensureFollowed();

    await this.send('continue', this.#subscriptionId, operationId);
  }

  /**
   * chainHead_unpin
   * @protected
   */
  protected async unpin(hashes: BlockHash | BlockHash[]): Promise<void> {
    await this.#ensureFollowed();

    if (Array.isArray(hashes) && hashes.length === 0) return;

    await this.send('unpin', this.#subscriptionId, hashes);
  }

  #__unsafe__isSmoldot(): boolean {
    // @ts-ignore  a trick internally to check whether a provider is using smoldot connection
    return typeof this.client.provider['chain'] === 'function';
  }

  /**
   * Clears the internal cache used for storing query results (both chainHead & archive instances)
   * This can be useful for memory management or when you want to force fresh data retrieval.
   *
   * @example
   * ```typescript
   * // Clear all cached results
   * chainHead.clearCache();
   * ```
   */
  clearCache(): void {
    this.#cache.clear();
    this.#archive?.clearCache();
  }

  holdBlock(hash: BlockHash) {
    this.#ensurePinnedHash(hash);
    this.#blockUsage.use(hash);
  }

  releaseBlock(hash: BlockHash) {
    this.#blockUsage.release(hash);
  }
}
