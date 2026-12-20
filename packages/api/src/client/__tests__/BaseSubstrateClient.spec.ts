import { $Metadata, unwrapOpaqueMetadata } from '@dedot/codecs';
import staticSubstrateV15 from '@dedot/codecs/metadata/__tests__/substrate-v15-hex.js';
import { type JsonRpcProvider, MaxRetryAttemptedError, WsProvider } from '@dedot/providers';
import { type IStorage } from '@dedot/storage';
import { deferred, JsonRpcV2NotSupportedError } from '@dedot/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseSubstrateClient } from '../BaseSubstrateClient.js';
import MockProvider from './MockProvider.js';

// A WsProvider that never opens a real socket - used to test endpoint switching behavior
class MockWsProvider extends WsProvider {
  disconnectCalls: boolean[] = [];
  failOnSwitch: boolean = false;

  constructor() {
    // Two endpoints, so an initialization failure on the first one still has somewhere to go
    super(['ws://127.0.0.1:1', 'ws://127.0.0.1:2']);
  }

  async connect(): Promise<this> {
    this._setStatus('connected');
    return this;
  }

  async disconnect(switchEndpoint?: boolean): Promise<void> {
    this.disconnectCalls.push(!!switchEndpoint);

    if (this.failOnSwitch) {
      this.emit('error', new MaxRetryAttemptedError('Cannot reconnect to network after 3 retry attempts'));
      this._setStatus('disconnected');
      return;
    }

    // Simulate an automatic reconnection to a different endpoint
    this._setStatus('disconnected');
    setTimeout(() => this._setStatus('connected'), 10);
  }
}

// Create a mock implementation of BaseSubstrateClient for testing
class MockBaseSubstrateClient extends BaseSubstrateClient {
  constructor(provider: JsonRpcProvider = new MockProvider()) {
    super('v2', provider);
  }

  // Expose protected methods for testing
  public exposedSafeSetMetadataToCache(key: string, value: string): Promise<void> {
    return this.safeSetMetadataToCache(key, value);
  }

  public exposedApplyRuntimeUpgrade(runtimeVersion: any, block: any, hash?: any): Promise<void> {
    return this.applyRuntimeUpgrade(runtimeVersion, block, hash);
  }

  // Implement abstract methods
  protected async doInitialize() {
    // No-op for testing
  }

  get query(): any {
    // Mock implementation - not actually used in tests
    return {} as any;
  }

  get tx(): any {
    // Mock implementation - not actually used in tests
    return {} as any;
  }

  protected callAt(): any {
    // Mock implementation - not actually used in tests
    return {} as any;
  }

  at(): any {
    // Mock implementation - not actually used in tests
    return Promise.resolve({} as any);
  }
}

// Create a mock implementation of IStorage
class MockStorage implements IStorage {
  private storage: Map<string, string> = new Map();
  private maxSize: number = Infinity;
  private currentSize: number = 0;

  constructor(options?: { maxSize?: number }) {
    this.maxSize = options?.maxSize || Infinity;
  }

  async get(key: string): Promise<string | null> {
    return this.storage.get(key) || null;
  }

  async set(key: string, value: string): Promise<string> {
    // Check if adding this value would exceed the max size
    if (this.currentSize + value.length > this.maxSize) {
      throw new Error('Storage limit exceeded');
    }

    // Store the value
    if (this.storage.has(key)) {
      this.currentSize -= this.storage.get(key)!.length;
    }
    this.storage.set(key, value);
    this.currentSize += value.length;
    return value;
  }

  async remove(key: string): Promise<void> {
    if (this.storage.has(key)) {
      this.currentSize -= this.storage.get(key)!.length;
      this.storage.delete(key);
    }
  }

  async clear(): Promise<void> {
    this.storage.clear();
    this.currentSize = 0;
  }

  async length(): Promise<number> {
    return this.storage.size;
  }

  async keys(): Promise<string[]> {
    return Array.from(this.storage.keys());
  }
}

describe('BaseSubstrateClient', () => {
  describe('safeSetMetadataToCache', () => {
    let client: MockBaseSubstrateClient;
    let consoleSpy: { warn: any; error: any; info: any };

    beforeEach(() => {
      client = new MockBaseSubstrateClient();

      // Spy on console methods
      consoleSpy = {
        warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
        error: vi.spyOn(console, 'error').mockImplementation(() => {}),
        info: vi.spyOn(console, 'info').mockImplementation(() => {}),
      };
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should successfully set metadata in cache on first try', async () => {
      // Create a mock storage that will succeed
      const mockStorage = new MockStorage();

      // Set the mock storage on the client
      (client as any)._localCache = mockStorage;

      // Call the method
      await client.exposedSafeSetMetadataToCache('RAW_META/0x123/1', 'test-metadata-value');

      // Verify the storage was updated
      expect(await mockStorage.get('RAW_META/0x123/1')).toBe('test-metadata-value');

      // Verify no console warnings or errors were logged
      expect(consoleSpy.warn).not.toHaveBeenCalled();
      expect(consoleSpy.error).not.toHaveBeenCalled();
      expect(consoleSpy.info).not.toHaveBeenCalled();
    });

    it('should clean up old metadata entries and retry when storage fails', async () => {
      // Create a simple storage
      const mockStorage = new MockStorage();

      // Set the mock storage on the client
      (client as any)._localCache = mockStorage;

      // Add some existing metadata entries
      await mockStorage.set('RAW_META/0x123/1', 'old-metadata-1');
      await mockStorage.set('RAW_META/0x456/1', 'old-metadata-2');
      await mockStorage.set('RAW_META/0x789/1', 'old-metadata-3');
      await mockStorage.set('OTHER_KEY', 'non-metadata-value');

      // Mock the set method to fail on first call, then succeed
      const setSpy = vi.spyOn(mockStorage, 'set');
      setSpy.mockImplementationOnce(() => {
        throw new Error('Storage limit exceeded');
      });

      // Call the method with a new key
      await client.exposedSafeSetMetadataToCache('RAW_META/0xabc/2', 'new-metadata-value');

      // Verify the old metadata entries were removed
      expect(await mockStorage.get('RAW_META/0x123/1')).toBeNull();
      expect(await mockStorage.get('RAW_META/0x456/1')).toBeNull();
      expect(await mockStorage.get('RAW_META/0x789/1')).toBeNull();

      // Verify the non-metadata entry was preserved
      expect(await mockStorage.get('OTHER_KEY')).toBe('non-metadata-value');

      // Verify the new metadata was stored
      expect(await mockStorage.get('RAW_META/0xabc/2')).toBe('new-metadata-value');

      // Verify console messages
      expect(consoleSpy.warn).toHaveBeenCalledWith(
        'Failed to store metadata in cache, attempting to clean up old entries:',
        expect.any(Error),
      );
      expect(consoleSpy.info).toHaveBeenCalledWith('Cleaned up 3 old metadata entries, trying again');
      expect(consoleSpy.error).not.toHaveBeenCalled();
    });

    it('should handle failure even after cleanup', async () => {
      // Create a simple storage
      const mockStorage = new MockStorage();

      // Set the mock storage on the client
      (client as any)._localCache = mockStorage;

      // Add some existing metadata entries
      await mockStorage.set('RAW_META/0x123/1', 'old-metadata-1');
      await mockStorage.set('RAW_META/0x456/1', 'old-metadata-2');

      // Mock the set method to fail on both calls
      const setSpy = vi.spyOn(mockStorage, 'set');
      setSpy
        .mockImplementationOnce(() => {
          throw new Error('Storage limit exceeded');
        })
        .mockImplementationOnce(() => {
          throw new Error('Storage limit exceeded even after cleanup');
        });

      // Call the method
      await client.exposedSafeSetMetadataToCache('RAW_META/0xabc/2', 'new-metadata-value');

      // Verify the old metadata entries were removed during cleanup
      expect(await mockStorage.get('RAW_META/0x123/1')).toBeNull();
      expect(await mockStorage.get('RAW_META/0x456/1')).toBeNull();

      // Verify the new metadata was not stored due to persistent failure
      expect(await mockStorage.get('RAW_META/0xabc/2')).toBeNull();

      // Verify console messages
      expect(consoleSpy.warn).toHaveBeenCalledWith(
        'Failed to store metadata in cache, attempting to clean up old entries:',
        expect.any(Error),
      );
      expect(consoleSpy.info).toHaveBeenCalledWith('Cleaned up 2 old metadata entries, trying again');
      expect(consoleSpy.error).toHaveBeenCalledWith('Failed to store metadata even after cleanup:', expect.any(Error));
    });

    it('should not remove the current key during cleanup', async () => {
      // Create a simple storage
      const mockStorage = new MockStorage();

      // Set the mock storage on the client
      (client as any)._localCache = mockStorage;

      // Add some existing metadata entries including the key we're trying to set
      await mockStorage.set('RAW_META/0x123/1', 'old-metadata-1');
      await mockStorage.set('RAW_META/0xabc/2', 'existing-value');

      // Mock the set method to fail on first call, then succeed
      const setSpy = vi.spyOn(mockStorage, 'set');
      setSpy.mockImplementationOnce(() => {
        throw new Error('Storage limit exceeded');
      });

      // Call the method with the same key
      await client.exposedSafeSetMetadataToCache('RAW_META/0xabc/2', 'new-metadata-value');

      // Verify only the other metadata entry was removed
      expect(await mockStorage.get('RAW_META/0x123/1')).toBeNull();

      // Verify the new metadata was stored
      expect(await mockStorage.get('RAW_META/0xabc/2')).toBe('new-metadata-value');
    });

    it('should handle size-based storage limits', async () => {
      // Create a mock storage with a size limit
      const mockStorage = new MockStorage({ maxSize: 100 });

      // Set the mock storage on the client
      (client as any)._localCache = mockStorage;

      // Add some existing metadata entries that take up space
      await mockStorage.set('RAW_META/0x123/1', 'a'.repeat(30));
      await mockStorage.set('RAW_META/0x456/1', 'b'.repeat(30));
      await mockStorage.set('RAW_META/0x789/1', 'c'.repeat(30));

      // Try to add a new entry that would exceed the limit
      await client.exposedSafeSetMetadataToCache('RAW_META/0xabc/2', 'd'.repeat(40));

      // Verify the old metadata entries were removed
      const keys = await mockStorage.keys();
      expect(keys).toHaveLength(1);
      expect(keys[0]).toBe('RAW_META/0xabc/2');

      // Verify the new metadata was stored
      expect(await mockStorage.get('RAW_META/0xabc/2')).toBe('d'.repeat(40));
    });

    it('should do nothing if localCache is not available', async () => {
      // Set the localCache to undefined
      (client as any)._localCache = undefined;

      // Call the method
      await client.exposedSafeSetMetadataToCache('RAW_META/0x123/1', 'test-metadata-value');

      // Verify no console messages
      expect(consoleSpy.warn).not.toHaveBeenCalled();
      expect(consoleSpy.error).not.toHaveBeenCalled();
      expect(consoleSpy.info).not.toHaveBeenCalled();
    });
  });

  describe('clearCache', () => {
    let client: MockBaseSubstrateClient;
    let mockLocalCache: MockStorage;

    beforeEach(() => {
      client = new MockBaseSubstrateClient();
      mockLocalCache = new MockStorage();

      // Set up mocks
      (client as any)._localCache = mockLocalCache;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should clear both _localCache and _apiAtCache when keepMetadataCache=false (default)', async () => {
      // Spy on cache clear methods
      const localCacheClearSpy = vi.spyOn(mockLocalCache, 'clear');
      const apiAtCacheClearSpy = vi.spyOn((client as any)._apiAtCache, 'clear');

      // Call clearCache with default parameter (false)
      await client.clearCache();

      // Verify both caches were cleared
      expect(localCacheClearSpy).toHaveBeenCalledTimes(1);
      expect(apiAtCacheClearSpy).toHaveBeenCalledTimes(1);
    });

    it('should clear both _localCache and _apiAtCache when keepMetadataCache=false explicitly', async () => {
      // Spy on cache clear methods
      const localCacheClearSpy = vi.spyOn(mockLocalCache, 'clear');
      const apiAtCacheClearSpy = vi.spyOn((client as any)._apiAtCache, 'clear');

      // Call clearCache with explicit false parameter
      await client.clearCache(false);

      // Verify both caches were cleared
      expect(localCacheClearSpy).toHaveBeenCalledTimes(1);
      expect(apiAtCacheClearSpy).toHaveBeenCalledTimes(1);
    });

    it('should only clear _apiAtCache when keepMetadataCache=true', async () => {
      // Spy on cache clear methods
      const localCacheClearSpy = vi.spyOn(mockLocalCache, 'clear');
      const apiAtCacheClearSpy = vi.spyOn((client as any)._apiAtCache, 'clear');

      // Call clearCache with keepMetadataCache=true
      await client.clearCache(true);

      // Verify only _apiAtCache was cleared, not _localCache
      expect(localCacheClearSpy).not.toHaveBeenCalled();
      expect(apiAtCacheClearSpy).toHaveBeenCalledTimes(1);
    });

    it('should not throw error when _localCache is undefined', async () => {
      // Set _localCache to undefined
      (client as any)._localCache = undefined;

      // Spy on _apiAtCache clear method
      const apiAtCacheClearSpy = vi.spyOn((client as any)._apiAtCache, 'clear');

      // Call clearCache - should not throw
      await expect(client.clearCache()).resolves.toBeUndefined();
      await expect(client.clearCache(true)).resolves.toBeUndefined();

      // Verify _apiAtCache was still cleared both times
      expect(apiAtCacheClearSpy).toHaveBeenCalledTimes(2);
    });

    it('should handle _localCache.clear() throwing an error', async () => {
      // Make _localCache.clear() throw an error
      vi.spyOn(mockLocalCache, 'clear').mockRejectedValue(new Error('Cache clear failed'));

      // Spy on _apiAtCache clear method
      const apiAtCacheClearSpy = vi.spyOn((client as any)._apiAtCache, 'clear');

      // Call clearCache - should propagate the error
      await expect(client.clearCache(false)).rejects.toThrow('Cache clear failed');

      // Verify _apiAtCache was not called due to the error
      expect(apiAtCacheClearSpy).not.toHaveBeenCalled();
    });

    it('should still work when keepMetadataCache=true even if _localCache would fail', async () => {
      // Make _localCache.clear() throw an error (but it shouldn't be called)
      vi.spyOn(mockLocalCache, 'clear').mockRejectedValue(new Error('Cache clear failed'));

      // Spy on _apiAtCache clear method
      const apiAtCacheClearSpy = vi.spyOn((client as any)._apiAtCache, 'clear');

      // Call clearCache with keepMetadataCache=true - should not throw
      await expect(client.clearCache(true)).resolves.toBeUndefined();

      // Verify _apiAtCache was cleared
      expect(apiAtCacheClearSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('connect() error semantics', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('does not reject connect() on transient provider errors before connection', async () => {
      const client = new MockBaseSubstrateClient();
      const provider = client.provider as MockProvider;

      // Simulate a provider that hits a transient socket error first,
      // then successfully connects (e.g., retrying a different endpoint)
      vi.spyOn(provider, 'connect').mockImplementation(async () => {
        provider.emit('error', new Error('transient socket error'));
        setTimeout(() => provider.setStatus('connected'), 10);
        return provider;
      });

      await expect(client.connect()).resolves.toBe(client);
    });

    it('rejects connect() when initialization fails', async () => {
      const client = new MockBaseSubstrateClient();
      vi.spyOn(client as any, 'initialize').mockRejectedValue(new Error('init failed'));

      await expect(client.connect()).rejects.toThrow('init failed');
    });

    it('switches endpoint when initialization fails and provider retry is enabled', async () => {
      const provider = new MockWsProvider();
      const client = new MockBaseSubstrateClient(provider);

      const doInitSpy = vi.spyOn(client as any, 'doInitialize').mockRejectedValueOnce(new Error('weird endpoint'));

      await expect(client.connect()).resolves.toBe(client);
      expect(provider.disconnectCalls).toEqual([true]);
      expect(doInitSpy).toHaveBeenCalledTimes(2);
    });

    it('does not switch endpoint when JSON-RPC v2 is not supported', async () => {
      const provider = new MockWsProvider();
      const client = new MockBaseSubstrateClient(provider);

      vi.spyOn(client as any, 'doInitialize').mockRejectedValue(new JsonRpcV2NotSupportedError('v2 not supported'));

      await expect(client.connect()).rejects.toThrow(JsonRpcV2NotSupportedError);
      expect(provider.disconnectCalls).toEqual([]);
    });

    it('rejects connect() when max retry attempts exhausted while switching endpoints', async () => {
      const provider = new MockWsProvider();
      provider.failOnSwitch = true;
      const client = new MockBaseSubstrateClient(provider);

      vi.spyOn(client as any, 'doInitialize').mockRejectedValue(new Error('weird endpoint'));

      await expect(client.connect()).rejects.toThrow(MaxRetryAttemptedError);
    });
  });

  describe('runtime upgrade lifecycle', () => {
    it('clears _runtimeUpgrading synchronously so back-to-back upgrades do not resolve early', async () => {
      const client = new MockBaseSubstrateClient();
      (client as any)._runtimeVersion = { specVersion: 1, apis: {} };

      const secondMetaGate = deferred<any>();
      let fetchCalls = 0;
      vi.spyOn(client as any, 'fetchMetadata').mockImplementation(async () => {
        fetchCalls += 1;
        return fetchCalls === 1 ? ({ latest: {} } as any) : secondMetaGate.promise;
      });
      vi.spyOn(client as any, 'setupMetadata').mockResolvedValue(undefined);

      const block1 = { hash: '0x01', number: 1, parent: '0x00', runtimeUpgraded: true };
      const block2 = { hash: '0x02', number: 2, parent: '0x01', runtimeUpgraded: true };

      // First upgrade completes; immediately start a second upgrade in the same tick (before any setTimeout)
      await client.exposedApplyRuntimeUpgrade({ specVersion: 2, apis: {} }, block1);
      const secondUpgrade = client.exposedApplyRuntimeUpgrade({ specVersion: 3, apis: {} }, block2);

      let resolvedEarly = false;
      const versionPromise = client.getRuntimeVersion().then((v) => {
        resolvedEarly = true;
        return v;
      });

      // Flush microtasks — second upgrade is still awaiting metadata, so getRuntimeVersion() must wait
      await Promise.resolve();
      await Promise.resolve();
      expect(resolvedEarly).toBe(false);

      secondMetaGate.resolve({ latest: {} });
      await secondUpgrade;

      const version = await versionPromise;
      expect(version.specVersion).toBe(3);
    });

    it('does not pre-mutate _runtimeVersion during fetchMetadata so concurrent onConnected rollback stays consistent', async () => {
      const provider = new MockWsProvider();
      const client = new MockBaseSubstrateClient(provider);
      await client.connect();

      const v1 = { specVersion: 1, apis: {} } as any;
      const v2 = { specVersion: 2, apis: {} } as any;
      (client as any)._runtimeVersion = v1;

      const metaGate = deferred<any>();
      vi.spyOn(client as any, 'fetchMetadata').mockImplementation(() => metaGate.promise);
      vi.spyOn(client as any, 'setupMetadata').mockResolvedValue(undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const block = { hash: '0x01', number: 1, parent: '0x00', runtimeUpgraded: true };
      const upgradePromise = client.exposedApplyRuntimeUpgrade(v2, block).catch(() => {});

      // While fetchMetadata is in flight, _runtimeVersion must still be v1
      expect(client.runtimeVersion.specVersion).toBe(1);

      // Simulate a concurrent reconnect failing initialization while upgrade fetchMetadata is in flight
      vi.spyOn(client as any, 'doInitialize').mockRejectedValueOnce(new Error('reconnect init failed'));
      const onConnectedPromise = (client as any).onConnected('ws://127.0.0.1:2');

      metaGate.reject(new Error('metadata fetch failed'));
      await upgradePromise;
      await onConnectedPromise;

      // Rollback from the failed reconnect must keep v1, never corrupting _runtimeVersion to uncommitted v2
      expect(client.runtimeVersion.specVersion).toBe(1);
    });

    it('does not overwrite _metadata when disconnected or superseded during setupMetadata cache write', async () => {
      const client = new MockBaseSubstrateClient();
      const v1 = { specVersion: 1, apis: {} } as any;
      const v2 = { specVersion: 2, apis: {} } as any;
      const v3 = { specVersion: 3, apis: {} } as any;
      const v2Meta = $Metadata.tryDecode(unwrapOpaqueMetadata(staticSubstrateV15));
      const v3Meta = { ...v2Meta, marker: 'v3' } as any;

      (client as any)._genesisHash = '0x00';
      (client as any)._runtimeVersion = v1;
      (client as any)._options.cacheMetadata = true;
      (client as any)._localCache = new MockStorage();

      const cacheWriteStarted = deferred<void>();
      const cacheWriteGate = deferred<void>();
      vi.spyOn(client as any, 'fetchMetadata').mockResolvedValue(v2Meta);
      vi.spyOn(client as any, 'safeSetMetadataToCache').mockImplementation(() => {
        cacheWriteStarted.resolve();
        return cacheWriteGate.promise;
      });
      const setMetadataSpy = vi.spyOn(client as any, 'setMetadata');

      const block = { hash: '0x01', number: 1, parent: '0x00', runtimeUpgraded: true };
      const upgradePromise = client.exposedApplyRuntimeUpgrade(v2, block);

      await cacheWriteStarted.promise;

      // Another path (e.g. reconnect) advances the client to v3 while v2's cache write is suspended
      (client as any)._runtimeVersion = v3;
      (client as any)._metadata = v3Meta;

      cacheWriteGate.resolve();
      await upgradePromise;

      // Stale v2 must not overwrite v3's metadata/registry or runtimeVersion
      expect(setMetadataSpy).not.toHaveBeenCalled();
      expect((client as any)._metadata).toBe(v3Meta);
      expect(client.runtimeVersion.specVersion).toBe(3);
    });

    it('does not write stale metadata to _localCache or evict active runtime cache entry when superseded during fetchMetadata', async () => {
      const client = new MockBaseSubstrateClient();
      const v1 = { specVersion: 1, apis: {} } as any;
      const v2 = { specVersion: 2, apis: {} } as any;
      const v3 = { specVersion: 3, apis: {} } as any;
      const rawV15 = unwrapOpaqueMetadata(staticSubstrateV15);
      const v2Meta = $Metadata.tryDecode(rawV15);
      const v3Meta = $Metadata.tryDecode(rawV15);

      // Quota fits only one encoded metadata blob so a stale v2 write would evict v3
      const storage = new MockStorage({ maxSize: rawV15.length + 100 });
      (client as any)._genesisHash = '0x00';
      (client as any)._runtimeVersion = v1;
      (client as any)._options.cacheMetadata = true;
      (client as any)._localCache = storage;

      const v2FetchStarted = deferred<void>();
      const v2FetchGate = deferred<any>();
      vi.spyOn(client as any, 'fetchMetadata').mockImplementation(() => {
        v2FetchStarted.resolve();
        return v2FetchGate.promise;
      });
      const safeCacheSpy = vi.spyOn(client as any, 'safeSetMetadataToCache');
      const setMetadataSpy = vi.spyOn(client as any, 'setMetadata');

      const staleSetup = (client as any).setupMetadata(undefined, v2);
      await v2FetchStarted.promise;

      // Another path commits v3 and caches its metadata while v2's fetchMetadata is still in flight
      await storage.set('RAW_META/0x00/3', rawV15);
      (client as any)._runtimeVersion = v3;
      (client as any)._metadata = v3Meta;

      v2FetchGate.resolve(v2Meta);
      await staleSetup;

      expect(safeCacheSpy).not.toHaveBeenCalled();
      expect(setMetadataSpy).not.toHaveBeenCalled();
      expect(await storage.get('RAW_META/0x00/3')).toBe(rawV15);
      expect(await storage.get('RAW_META/0x00/2')).toBeNull();
      expect((client as any)._metadata).toBe(v3Meta);
    });

    it('does not emit ready, mark initialized, or reset init failures for disconnected or superseded onConnected attempts', async () => {
      const provider = new MockWsProvider();
      vi.spyOn(provider, 'disconnect').mockResolvedValue(undefined);
      const client = new MockBaseSubstrateClient(provider);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});

      let readyCount = 0;
      client.on('ready', () => {
        readyCount += 1;
      });

      // 1. Disconnecting while initial doInitialize() is in flight must not emit 'ready' or set #initialized = true
      const initStarted = deferred<void>();
      const initGate = deferred<void>();
      vi.spyOn(client as any, 'doInitialize').mockImplementationOnce(async () => {
        initStarted.resolve();
        await initGate.promise;
      });
      const firstAttempt = (client as any).onConnected('ws://127.0.0.1:1');
      await initStarted.promise;

      await client.disconnect();
      // Re-attach listener to detect any post-disconnect 'ready' emission
      client.on('ready', () => {
        readyCount += 1;
      });

      initGate.resolve();
      await firstAttempt;
      expect(readyCount).toBe(0);

      // Verify #initialized is still false: a subsequent init failure runs cleanUp() in resetAfterInitFailure()
      const cleanUpSpy = vi.spyOn(client as any, 'cleanUp');
      vi.spyOn(client as any, 'doInitialize').mockImplementationOnce(async () => {
        cleanUpSpy.mockClear();
        (client as any)._genesisHash = '0x00';
        throw new Error('init failed');
      });
      await (client as any).onConnected('ws://127.0.0.1:1');
      expect(cleanUpSpy).toHaveBeenCalledTimes(1);
      expect((client as any)._genesisHash).toBeUndefined();

      // 2. After initialization, a stalled earlier reconnect resolving after a newer failed reconnect
      // must not emit 'ready' or reset #initFailures
      const limitedProvider = new MockWsProvider();
      vi.spyOn(limitedProvider, 'disconnect').mockResolvedValue(undefined);
      vi.spyOn(limitedProvider, 'maxRetryAttempts', 'get').mockReturnValue(1);
      const initializedClient = new MockBaseSubstrateClient(limitedProvider);
      await initializedClient.connect();

      let postInitReadyCount = 0;
      let initErrors = 0;
      initializedClient.on('ready', () => {
        postInitReadyCount += 1;
      });
      initializedClient.on('initError' as any, () => {
        initErrors += 1;
      });

      // Stalled reconnect #1 pauses in doInitialize()
      const staleStarted = deferred<void>();
      const staleGate = deferred<void>();
      vi.spyOn(initializedClient as any, 'doInitialize').mockImplementationOnce(async () => {
        staleStarted.resolve();
        await staleGate.promise;
      });
      const staleReconnect = (initializedClient as any).onConnected('ws://127.0.0.1:1');
      await staleStarted.promise;

      // Newer reconnect #2 fails (#initFailures = 1 <= maxRetryAttempts=1, so it switches endpoint)
      vi.spyOn(initializedClient as any, 'doInitialize').mockRejectedValueOnce(new Error('fail 1'));
      await (initializedClient as any).onConnected('ws://127.0.0.1:1');
      expect(initErrors).toBe(0);

      // Now stalled reconnect #1 resolves: must NOT emit 'ready' or reset #initFailures
      staleGate.resolve();
      await staleReconnect;
      expect(postInitReadyCount).toBe(0);

      // Reconnect #3 fails (#initFailures = 2 > maxRetryAttempts=1), so it must give up and emit initError
      vi.spyOn(initializedClient as any, 'doInitialize').mockRejectedValueOnce(new Error('fail 2'));
      await (initializedClient as any).onConnected('ws://127.0.0.1:2');
      expect(initErrors).toBe(1);
    });

    it('does not roll back a committed in-band upgrade on reconnect failure or throw on stale fetchMetadata rejection', async () => {
      const provider = new MockWsProvider();
      vi.spyOn(provider, 'disconnect').mockResolvedValue(undefined);
      const client = new MockBaseSubstrateClient(provider);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await client.connect();

      const v1 = { specVersion: 1, apis: {} } as any;
      const v2 = { specVersion: 2, apis: {} } as any;
      const v2Meta = $Metadata.tryDecode(unwrapOpaqueMetadata(staticSubstrateV15));
      (client as any)._genesisHash = '0x00';
      (client as any)._runtimeVersion = v1;

      // 1. A failed reconnect doInitialize() must not revert _runtimeVersion after an in-band upgrade committed v2
      const initStarted = deferred<void>();
      const initGate = deferred<void>();
      vi.spyOn(client as any, 'doInitialize').mockImplementationOnce(async () => {
        initStarted.resolve();
        await initGate.promise;
        throw new Error('reconnect rpc failed');
      });

      const reconnectPromise = (client as any).onConnected('ws://127.0.0.1:2');
      await initStarted.promise;

      // In-band upgrade commits v2 + metadata while reconnect is in flight
      (client as any)._metadata = v2Meta;
      (client as any)._runtimeVersion = v2;

      initGate.resolve();
      await reconnectPromise;

      expect(client.runtimeVersion.specVersion).toBe(2);
      expect((client as any)._metadata).toBe(v2Meta);

      // 2. A stale fetchMetadata() rejection inside setupMetadata() after an in-band upgrade commits
      // must return cleanly instead of throwing
      const v3 = { specVersion: 3, apis: {} } as any;
      const fetchStarted = deferred<void>();
      const fetchGate = deferred<any>();
      vi.spyOn(client as any, 'fetchMetadata').mockImplementationOnce(() => {
        fetchStarted.resolve();
        return fetchGate.promise;
      });

      const setupPromise = (client as any).setupMetadata(undefined, v3, (client as any).initGeneration);
      await fetchStarted.promise;

      // In-band upgrade commits v3 while setupMetadata's fetchMetadata is still in flight
      (client as any)._runtimeVersion = v3;
      fetchGate.reject(new Error('stale metadata rpc failed'));

      await expect(setupPromise).resolves.toBeUndefined();
      expect(client.runtimeVersion.specVersion).toBe(3);
    });
  });
});
