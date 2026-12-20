import { StorageData, StorageKey } from '@dedot/codecs';
import { Callback, Unsub } from '@dedot/types';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { V2Client } from '../../client/V2Client.js';
import { PinnedBlock } from '../../json-rpc/group/ChainHead/ChainHead.js';
import { NewStorageQuery } from '../NewStorageQuery.js';

// Mock the V2Client and ChainHead
vi.mock('../../client/V2Client.js', () => {
  return {
    V2Client: vi.fn().mockImplementation(() => {
      return {
        rpcVersion: 'v2',
        on: vi.fn().mockReturnValue(vi.fn()),
        chainHead: {
          storage: vi.fn(),
          on: vi.fn(),
          bestBlock: vi.fn(),
        },
      };
    }),
  };
});

describe('NewBaseStorageQuery', () => {
  let mockClient: V2Client;
  let service: NewStorageQuery;
  let mockKeys: StorageKey[];

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();

    // Create a mock client
    mockClient = new V2Client({} as any);

    // Create the service
    service = new NewStorageQuery(mockClient);

    // Create some test keys
    mockKeys = ['0x01', '0x02'] as StorageKey[];
  });

  describe('query method', () => {
    it('should call chainHead.storage with the correct parameters', async () => {
      // Setup mock response
      const mockResults = [
        { key: '0x01', value: '0xvalue1' },
        { key: '0x02', value: '0xvalue2' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Call the method
      await service.query(mockKeys);

      // Verify the chainHead call
      expect(mockClient.chainHead.storage).toHaveBeenCalledTimes(1);
      expect(mockClient.chainHead.storage).toHaveBeenCalledWith([
        { type: 'value', key: '0x01' },
        { type: 'value', key: '0x02' },
      ]);
    });

    it('should return a record mapping keys to values', async () => {
      // Setup mock response with values in a different order than the keys
      const mockResults = [
        { key: '0x02', value: '0xvalue2' },
        { key: '0x01', value: '0xvalue1' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Call the method
      const result = await service.query(mockKeys);

      // Verify the result
      expect(result).toEqual({
        '0x01': '0xvalue1',
        '0x02': '0xvalue2',
      });
    });

    it('should handle undefined values', async () => {
      // Setup mock response with an undefined value
      const mockResults = [
        { key: '0x01', value: '0xvalue1' },
        { key: '0x02', value: undefined },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Call the method
      const result = await service.query(mockKeys);

      // Verify the result
      expect(result).toEqual({
        '0x01': '0xvalue1',
        '0x02': undefined,
      });
    });

    it('should handle missing keys in the response', async () => {
      // Setup mock response with a missing key
      const mockResults = [{ key: '0x01', value: '0xvalue1' }];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Call the method
      const result = await service.query(mockKeys);

      // Verify the result
      expect(result).toEqual({
        '0x01': '0xvalue1',
        '0x02': undefined,
      });
    });

    it('should handle empty response', async () => {
      // Setup mock response with no results
      const mockResults: any[] = [];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Call the method
      const result = await service.query(mockKeys);

      // Verify the result
      expect(result).toEqual({
        '0x01': undefined,
        '0x02': undefined,
      });
    });
  });

  describe('subscribe method', () => {
    it('should call chainHead.bestBlock and client.on with the correct parameters', async () => {
      // Setup mock response for bestBlock
      const mockBestBlock = { hash: '0xbesthash' };
      (mockClient.chainHead.bestBlock as any).mockResolvedValue(mockBestBlock);

      // Setup mock response for on
      const mockUnsub = vi.fn();
      (mockClient.on as any).mockReturnValue(mockUnsub);

      // Setup mock response for storage
      const mockResults = [
        { key: '0x01', value: '0xvalue1' },
        { key: '0x02', value: '0xvalue2' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Mock callback
      const callback = vi.fn();

      // Call the method
      await service.subscribe(mockKeys, callback);

      // Verify the chainHead calls
      expect(mockClient.chainHead.bestBlock).toHaveBeenCalledTimes(1);
      expect(mockClient.on).toHaveBeenCalledTimes(1);
      expect(mockClient.on).toHaveBeenCalledWith('bestBlock', expect.any(Function));
      expect(mockClient.chainHead.storage).toHaveBeenCalledTimes(1);
      expect(mockClient.chainHead.storage).toHaveBeenCalledWith(
        [
          { type: 'value', key: '0x01' },
          { type: 'value', key: '0x02' },
        ],
        undefined,
        '0xbesthash',
      );
    });

    it('should call the callback when changes are detected', async () => {
      // Setup mock response for bestBlock
      const mockBestBlock = { hash: '0xbesthash' };
      (mockClient.chainHead.bestBlock as any).mockResolvedValue(mockBestBlock);

      // Setup mock response for on
      let onCallback: Function | undefined;
      const mockUnsub = vi.fn();
      (mockClient.on as any).mockImplementation((event: string, cb: Function) => {
        onCallback = cb;
        return mockUnsub;
      });

      // Setup mock response for initial storage call
      const mockInitialResults = [
        { key: '0x01', value: '0xvalue1' },
        { key: '0x02', value: '0xvalue2' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValueOnce(mockInitialResults);

      // Mock callback
      const callback = vi.fn();

      // Call the method
      await service.subscribe(mockKeys, callback);

      // Verify the callback was called with initial values
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith({
        '0x01': '0xvalue1',
        '0x02': '0xvalue2',
      });

      // Reset the callback mock
      callback.mockReset();

      // Setup mock response for subsequent storage call
      const mockNewResults = [
        { key: '0x01', value: '0xnewvalue1' },
        { key: '0x02', value: '0xnewvalue2' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValueOnce(mockNewResults);

      // Simulate a new block event
      const mockNewBlock = { hash: '0xnewhash', number: 123, parent: '0xparenthash' } as PinnedBlock;
      if (onCallback) {
        await onCallback(mockNewBlock);
      }

      // Verify the callback was called with new values
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith({
        '0x01': '0xnewvalue1',
        '0x02': '0xnewvalue2',
      });
    });

    it('should not call the callback when no changes are detected', async () => {
      // Setup mock response for bestBlock
      const mockBestBlock = { hash: '0xbesthash' };
      (mockClient.chainHead.bestBlock as any).mockResolvedValue(mockBestBlock);

      // Setup mock response for on
      let onCallback: Function | undefined;
      const mockUnsub = vi.fn();
      (mockClient.on as any).mockImplementation((event: string, cb: Function) => {
        onCallback = cb;
        return mockUnsub;
      });

      // Setup mock response for initial storage call
      const mockResults = [
        { key: '0x01', value: '0xvalue1' },
        { key: '0x02', value: '0xvalue2' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Mock callback
      const callback = vi.fn();

      // Call the method
      await service.subscribe(mockKeys, callback);

      // Verify the callback was called with initial values
      expect(callback).toHaveBeenCalledTimes(1);

      // Reset the callback mock
      callback.mockReset();

      // Simulate a new block event with the same values
      const mockNewBlock = { hash: '0xnewhash', number: 123, parent: '0xparenthash' } as PinnedBlock;
      if (onCallback) {
        await onCallback(mockNewBlock);
      }

      // Verify the callback was not called again
      expect(callback).not.toHaveBeenCalled();
    });

    it('should not call the callback for a pull that finishes after unsubscribing', async () => {
      (mockClient.chainHead.bestBlock as any).mockResolvedValue({ hash: '0xbesthash' });

      let onBestBlock: ((block: any) => void) | undefined;
      (mockClient.on as any).mockImplementation((_event: string, handler: (block: any) => void) => {
        onBestBlock = handler;
        return vi.fn();
      });

      // Initial pull resolves straight away
      (mockClient.chainHead.storage as any).mockResolvedValueOnce([{ key: '0x01', value: '0xvalue1' }]);

      const callback = vi.fn();
      const unsub = await service.subscribe(mockKeys, callback);
      expect(callback).toHaveBeenCalledTimes(1);

      // A best block arrives; its storage call is still pending when we unsubscribe
      let resolveStorage: (value: any) => void = () => {};
      (mockClient.chainHead.storage as any).mockReturnValueOnce(new Promise((resolve) => (resolveStorage = resolve)));
      onBestBlock!({ hash: '0xnewhash' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockClient.chainHead.storage).toHaveBeenCalledTimes(2);

      await unsub();

      // The pending storage call now returns a changed value
      resolveStorage([{ key: '0x01', value: '0xvalue2' }]);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('should return an unsubscribe function', async () => {
      // Setup mock response for bestBlock
      const mockBestBlock = { hash: '0xbesthash' };
      (mockClient.chainHead.bestBlock as any).mockResolvedValue(mockBestBlock);

      // Setup mock response for on
      const mockUnsub = vi.fn();
      (mockClient.on as any).mockReturnValue(mockUnsub);

      // Setup mock response for storage
      const mockResults = [
        { key: '0x01', value: '0xvalue1' },
        { key: '0x02', value: '0xvalue2' },
      ];
      (mockClient.chainHead.storage as any).mockResolvedValue(mockResults);

      // Call the method
      const unsub = await service.subscribe(mockKeys, vi.fn());

      // Verify the unsubscribe function
      expect(typeof unsub).toBe('function');

      // Call the unsubscribe function
      await unsub();

      // Verify the mock unsubscribe was called
      expect(mockUnsub).toHaveBeenCalledTimes(1);
    });

    it('should log RPC errors on subsequent pulls and continue processing later blocks', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        (mockClient.chainHead.bestBlock as any).mockResolvedValue({ hash: '0xbesthash' });

        let onBestBlock: ((block: any) => void) | undefined;
        (mockClient.on as any).mockImplementation((_event: string, handler: (block: any) => void) => {
          onBestBlock = handler;
          return vi.fn();
        });

        const rpcError = new Error('chainHead storage RPC failed');
        (mockClient.chainHead.storage as any)
          .mockResolvedValueOnce([{ key: '0x01', value: '0xvalue1' }])
          .mockRejectedValueOnce(rpcError)
          .mockResolvedValueOnce([{ key: '0x01', value: '0xvalue2' }]);

        const callback = vi.fn();
        await service.subscribe(mockKeys, callback);
        expect(callback).toHaveBeenCalledTimes(1);

        // Second block fails RPC
        onBestBlock!({ hash: '0xblock2' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith('Error pulling storage update:', rpcError);
        expect(callback).toHaveBeenCalledTimes(1);

        // Third block succeeds and delivers the update
        onBestBlock!({ hash: '0xblock3' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(callback).toHaveBeenCalledTimes(2);
        expect(callback).toHaveBeenLastCalledWith({ '0x01': '0xvalue2', '0x02': undefined });
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it('should log errors thrown by the callback on subsequent pulls and continue processing', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        (mockClient.chainHead.bestBlock as any).mockResolvedValue({ hash: '0xbesthash' });

        let onBestBlock: ((block: any) => void) | undefined;
        (mockClient.on as any).mockImplementation((_event: string, handler: (block: any) => void) => {
          onBestBlock = handler;
          return vi.fn();
        });

        (mockClient.chainHead.storage as any)
          .mockResolvedValueOnce([{ key: '0x01', value: '0xvalue1' }])
          .mockResolvedValueOnce([{ key: '0x01', value: '0xvalue2' }])
          .mockResolvedValueOnce([{ key: '0x01', value: '0xvalue3' }]);

        const callbackError = new Error('user callback exploded');
        const callback = vi
          .fn()
          .mockImplementationOnce(() => {})
          .mockImplementationOnce(() => {
            throw callbackError;
          })
          .mockImplementationOnce(() => {});

        await service.subscribe(mockKeys, callback);

        onBestBlock!({ hash: '0xblock2' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith('Error pulling storage update:', callbackError);

        onBestBlock!({ hash: '0xblock3' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(callback).toHaveBeenCalledTimes(3);
        expect(callback).toHaveBeenLastCalledWith({ '0x01': '0xvalue3', '0x02': undefined });
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it('should silently ignore queue cancellation errors from clear() and unsubscribe()', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        (mockClient.chainHead.bestBlock as any).mockResolvedValue({ hash: '0xbesthash' });

        let onBestBlock: ((block: any) => void) | undefined;
        (mockClient.on as any).mockImplementation((_event: string, handler: (block: any) => void) => {
          onBestBlock = handler;
          return vi.fn();
        });

        // Initial pull succeeds immediately
        (mockClient.chainHead.storage as any).mockResolvedValueOnce([{ key: '0x01', value: '0xvalue1' }]);

        const callback = vi.fn();
        const unsub = await service.subscribe(mockKeys, callback);

        // Make the next pull slow so subsequent events queue up and trigger pullQueue.clear() (size >= 3)
        let resolveSlowPull: (value: any) => void = () => {};
        (mockClient.chainHead.storage as any)
          .mockReturnValueOnce(new Promise((resolve) => (resolveSlowPull = resolve)))
          .mockResolvedValueOnce([{ key: '0x01', value: '0xvalue5' }]);

        onBestBlock!({ hash: '0xblock2' }); // in-flight
        onBestBlock!({ hash: '0xblock3' }); // queued #1
        onBestBlock!({ hash: '0xblock4' }); // queued #2
        onBestBlock!({ hash: '0xblock5' }); // queued #3
        onBestBlock!({ hash: '0xblock6' }); // triggers pullQueue.clear() then enqueues #6

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(consoleErrorSpy).not.toHaveBeenCalled();

        // Now unsubscribe while block2 is still in flight and block6 is queued -> triggers pullQueue.cancel()
        await unsub();
        resolveSlowPull([{ key: '0x01', value: '0xvalue2' }]);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(consoleErrorSpy).not.toHaveBeenCalled();
        expect(callback).toHaveBeenCalledTimes(1);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });
});
