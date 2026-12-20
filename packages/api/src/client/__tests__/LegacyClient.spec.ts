import { SubstrateRuntimeVersion } from '@dedot/api';
import { $Header, type Header, type RuntimeVersion, unwrapOpaqueMetadata } from '@dedot/codecs';
import { westendMetadataV16 } from '@dedot/codecs/metadata/__tests__/shared.js';
import staticSubstrateV15 from '@dedot/codecs/metadata/__tests__/substrate-v15-hex.js';
import { WsProvider } from '@dedot/providers';
import type { AnyShape } from '@dedot/shape';
import * as $ from '@dedot/shape';
import { createShape } from '@dedot/shape';
import {
  blake2_256,
  deferred,
  HexString,
  hexToU8a,
  keccak_256,
  stringCamelCase,
  stringPascalCase,
  u8aToHex,
  waitFor,
} from '@dedot/utils';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { LegacyClient } from '../LegacyClient.js';
import MockProvider, { MockedRuntimeVersion } from './MockProvider.js';

describe('LegacyClient', () => {
  it('should throws error for invalid endpoint', async () => {
    await expect(async () => {
      await LegacyClient.new(new WsProvider('invalid_endpoint'));
    }).rejects.toThrowError(
      'Invalid websocket endpoint invalid_endpoint, a valid endpoint should start with wss:// or ws://',
    );
  });

  describe('cache disabled', () => {
    let api: LegacyClient, provider: MockProvider;
    beforeEach(async () => {
      provider = new MockProvider();
      api = await LegacyClient.new({ provider });
    });

    afterEach(async () => {
      api && (await api.disconnect());
      vi.restoreAllMocks();
    });

    it('should create new api instance', async () => {
      expect(api.rpc).toBeDefined();
      expect(api.query).toBeDefined();
      expect(api.events).toBeDefined();
      expect(api.errors).toBeDefined();
      expect(api.consts).toBeDefined();
      expect(api.metadata.version).toEqual('V15');
      expect(api.currentMetadataKey).toEqual(
        `RAW_META/0x0000000000000000000000000000000000000000000000000000000000000000/1`,
      );
    });

    describe('const', () => {
      it('should inspect constants', () => {
        api.metadata.latest.pallets.forEach((pallet) => {
          pallet.constants.forEach((cnst) => {
            expect(() => api.consts[stringCamelCase(pallet.name)][stringCamelCase(cnst.name)]).not.toThrowError();
          });
        });
      });

      it('should throw error if constants not found', () => {
        expect(() => {
          api.consts.palletName.notFound;
        }).toThrowError(new Error('Pallet not found: palletName'));

        expect(() => {
          api.consts.system.notFound;
        }).toThrowError(new Error('Constant notFound not found in pallet system'));
      });
    });

    describe('storage query', () => {
      it('should query storage', () => {
        api.metadata.latest.pallets.forEach((pallet) => {
          pallet.storage?.entries.forEach((entry) => {
            expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)]).toBeDefined();
            expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].meta).toBeDefined();
            expectTypeOf(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].rawKey).toBeFunction();

            if (entry.storageType.type === 'Map') {
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].multi).toBeDefined();
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].entries).toBeDefined();
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].pagedKeys).toBeDefined();
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].pagedEntries).toBeDefined();
            } else {
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].multi).toBeUndefined();
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].entries).toBeUndefined();
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].pagedKeys).toBeUndefined();
              // @ts-ignore
              expect(api.query[stringCamelCase(pallet.name)][stringCamelCase(entry.name)].pagedEntries).toBeUndefined();
            }
          });
        });
      });

      it('should throws error if query entry not found', async () => {
        await expect(async () => {
          await api.query.palletName.notFound();
        }).rejects.toThrowError(new Error('Pallet not found: palletName'));

        await expect(async () => {
          // @ts-ignore
          await api.query.system.notFound();
        }).rejects.toThrowError(new Error(`Storage item not found: notFound`));
      });
    });

    describe('errors', () => {
      it('should inspect errors', () => {
        api.metadata.latest.pallets.forEach((pallet) => {
          if (!pallet.error) return;
          const event = api.metadata.latest.types[pallet.error.typeId];
          if (event.typeDef.type === 'Enum') {
            event.typeDef.value.members.forEach((m) => {
              expect(api.errors[stringCamelCase(pallet.name)][stringPascalCase(m.name)]).toHaveProperty(['is']);
            });
          }
        });
      });

      it('should throws error if error not found', () => {
        expect(() => {
          // @ts-ignore
          api.errors.palletName.notFound;
        }).toThrowError(new Error('Pallet not found: palletName'));

        expect(() => {
          // @ts-ignore
          api.errors.system.notFound;
        }).toThrowError(new Error(`Error def not found for notFound`));
      });
    });

    describe('events', () => {
      it('should inspect events', () => {
        api.metadata.latest.pallets.forEach((pallet) => {
          if (!pallet.event) return;
          const event = api.metadata.latest.types[pallet.event.typeId];
          if (event.typeDef.type === 'Enum') {
            event.typeDef.value.members.forEach((m) => {
              expect(api.events[stringCamelCase(pallet.name)][stringPascalCase(m.name)]).toHaveProperty(['is']);
            });
          }
        });
      });

      it('should throws error if event not found', () => {
        expect(() => {
          // @ts-ignore
          api.events.palletName.notFound;
        }).toThrowError(new Error('Pallet not found: palletName'));

        expect(() => {
          // @ts-ignore
          api.events.system.notFound;
        }).toThrowError(new Error(`Event def not found for notFound`));
      });
    });

    describe('rpc', () => {
      it('should call rpc methods', async () => {
        const providerSend = vi.spyOn(api.provider, 'send');

        await api.rpc.state_getMetadata();
        expect(providerSend).toBeCalledWith('state_getMetadata', []);

        await api.rpc.state_getRuntimeVersion();
        expect(providerSend).toBeCalledWith('state_getRuntimeVersion', []);
      });

      it('should call arbitrary rpc', async () => {
        const providerSend = vi.spyOn(api.provider, 'send').mockImplementation(() => vi.fn() as any);

        await api.rpc.module_rpc_name('param_1', 'param_2');
        expect(providerSend).toBeCalledWith('module_rpc_name', ['param_1', 'param_2']);
      });
    });

    describe('runtime apis call', () => {
      it('should works properly', async () => {
        const providerSend = vi.spyOn(api.provider, 'send');

        await api.call.metadata.metadata();
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata', '0x']);

        await api.call.metadata.metadataAtVersion(14);
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata_at_version', '0x0e000000']); // $.u32.decode(14) = '0x0e000000'
      });

      it('should throws error if runtime not support or call spec not found', async () => {
        expect(() => api.call.metadata.notFound()).toThrowError('Runtime api spec not found for Metadata_not_found');
        expect(() => api.call.notFound.notFound()).toThrowError('Runtime api spec not found for NotFound_not_found');
      });
    });

    describe('custom runtime apis call', () => {
      it('should works properly', async () => {
        const $testParamCodec = createShape({
          staticSize: 0,
          metadata: [],
          subAssert: vi.fn(),
          subEncode: vi.fn(),
          subDecode: vi.fn(() => 'decoded'),
        });
        const $mockCodec = createShape({
          staticSize: 0,
          metadata: [],
          subAssert: vi.fn(),
          subEncode: vi.fn(),
          subDecode: vi.fn(() => 'decoded'),
        });

        api = await LegacyClient.create({
          provider: new MockProvider(),
          runtimeApis: {
            Metadata: [
              {
                methods: {
                  testMethod: {
                    params: [
                      {
                        name: 'testParam',
                        codec: $testParamCodec as unknown as AnyShape,
                      },
                    ],
                    codec: $mockCodec as unknown as AnyShape,
                  },
                },
                version: 2,
              },
            ],
          },
        });

        await api.call.metadata.testMethod('hello');

        expect($testParamCodec.subEncode).toBeCalled();
        expect($mockCodec.subDecode).toBeCalled();
      });
    });

    describe('tx calls', () => {
      it('should be available', async () => {
        api.metadata.latest.pallets.forEach((pallet) => {
          if (!pallet.calls) return;
          const calls = api.metadata.latest.types[pallet.calls.typeId];
          if (calls.typeDef.type === 'Enum') {
            calls.typeDef.value.members.forEach((m) => {
              const tx = api.tx[stringCamelCase(pallet.name)][stringCamelCase(m.name)];
              expectTypeOf(tx).toBeFunction();
              expect(tx).toHaveProperty(['meta']);
            });
          }
        });
      });

      it('should throws error', async () => {
        expect(() => api.tx.system.notFound()).toThrowError(`Tx call spec not found for system.notFound`);
        expect(() => api.tx.notFound.notFound()).toThrowError(`Pallet not found: notFound`);
      });
    });

    describe('toTx', () => {
      it('should create submittable from unsigned extrinsic hex', () => {
        const tx = api.tx.system.remarkWithEvent('hello');
        const hex = tx.toHex();

        const submittable = api.toTx(hex);
        expect(submittable).toBeDefined();
        expect(submittable.callHex).toEqual(tx.callHex);
      });

      it('should create submittable from Extrinsic instance', () => {
        const tx = api.tx.system.remarkWithEvent('hello');

        const submittable = api.toTx(tx);
        expect(submittable).toBeDefined();
        expect(submittable.call).toEqual(tx.call);
      });

      it('should create submittable from Uint8Array of encoded extrinsic', () => {
        const tx = api.tx.system.remarkWithEvent('hello');
        const hex = tx.toHex();
        const u8a = hexToU8a(hex);

        const submittable = api.toTx(u8a);
        expect(submittable).toBeDefined();
        expect(submittable.callHex).toEqual(tx.callHex);
      });

      it('should create submittable from IRuntimeTxCall object', () => {
        const tx = api.tx.system.remarkWithEvent('hello');
        const call = tx.call;

        const submittable = api.toTx(call);
        expect(submittable).toBeDefined();
        expect(submittable.callHex).toEqual(tx.callHex);
      });

      it('should create submittable from runtime call hex (not full extrinsic)', () => {
        const tx = api.tx.system.remarkWithEvent('hello');
        const callHex = tx.callHex;

        const submittable = api.toTx(callHex);
        expect(submittable).toBeDefined();
        expect(submittable.callHex).toEqual(tx.callHex);
      });

      it('should create submittable from runtime call Uint8Array', () => {
        const tx = api.tx.system.remarkWithEvent('hello');
        const callU8a = tx.callU8a;

        const submittable = api.toTx(callU8a);
        expect(submittable).toBeDefined();
        expect(submittable.callHex).toEqual(tx.callHex);
      });

      it('should preserve preamble from extrinsic hex', () => {
        const tx = api.tx.system.remarkWithEvent('hello');
        const submittable = api.toTx(tx.toHex());
        expect(submittable.preamble).toEqual(tx.preamble);
      });

      it('should produce same encoded extrinsic from IRuntimeTxCall as from tx builder', () => {
        const tx = api.tx.system.remarkWithEvent('hello');

        const submittable = api.toTx(tx.call);
        expect(submittable.toHex()).toEqual(tx.toHex());
      });
    });

    describe('create api instance at a specific block', () => {
      it('should fetch runtime version for the block', async () => {
        const providerSend = vi.spyOn(provider, 'send');
        const _ = await api.at('0x12345678');

        // Now fetches runtime version from parent block (0x0c according to chain_getHeader mock)
        expect(providerSend).toBeCalledWith('chain_getHeader', ['0x12345678']);
        expect(providerSend).toBeCalledWith('state_getRuntimeVersion', ['0x0c']);
        // runtime version is not changing, so the metadata can be re-use
        expect(providerSend).not.toBeCalledWith('state_call', ['Metadata_metadata_at_version', '0x10000000', '0x0c']);
      });

      it('should re-fetch metadata if runtime version is changing', async () => {
        provider.setRpcRequest(
          'state_getRuntimeVersion',
          () => ({ ...MockedRuntimeVersion, specVersion: 0 }) as RuntimeVersion,
        );

        provider.setRpcRequest('state_call', async (params) => {
          return new Promise<HexString>((resolve) => {
            setTimeout(() => {
              if (params[0] === 'Metadata_metadata_versions') {
                resolve('0x0c100000000f0000000e000000');
              } else {
                resolve('0x');
              }
            }, 300);
          });
        });

        const providerSend = vi.spyOn(provider, 'send');
        const _ = await api.at('0x12345678');

        // Now fetches runtime version from parent block (0x0c according to chain_getHeader mock)
        expect(providerSend).toBeCalledWith('chain_getHeader', ['0x12345678']);
        expect(providerSend).toBeCalledWith('state_getRuntimeVersion', ['0x0c']);
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata_versions', '0x', '0x0c']); // $.u32.decode(16) = '0x10000000'
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata_at_version', '0x10000000', '0x0c']); // $.u32.decode(16) = '0x10000000'
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata_at_version', '0x0f000000', '0x0c']); // $.u32.decode(15) = '0x0f000000'
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata_at_version', '0x0e000000', '0x0c']); // $.u32.decode(14) = '0x0e000000'
      });

      it('should define valid props', async () => {
        const apiAt = await api.at('0x12345678');

        expect(apiAt.rpcVersion).toEqual('legacy');
        expect(apiAt.atBlockHash).toEqual('0x12345678');
        expect(apiAt.options).toBeDefined();
        expect(apiAt.runtimeVersion).toBeDefined();
        expect(apiAt.registry).toBeDefined();
        expect(apiAt.metadata.version).toEqual('V15');
        expect(apiAt.rpc).toBeDefined();
        expect(apiAt.query).toBeDefined();
        expect(apiAt.events).toBeDefined();
        expect(apiAt.errors).toBeDefined();
        expect(apiAt.consts).toBeDefined();
      });

      it('should call/query api with block hash', async () => {
        provider.setRpcRequest('state_getStorage', () => u8aToHex($.u32.encode(123)));

        const providerSend = vi.spyOn(api.provider, 'send');

        const atHash = '0x12345678';

        const apiAt = await api.at(atHash);

        await apiAt.rpc.system_chain();
        expect(providerSend).toBeCalledWith('system_chain', []);

        const key = apiAt.query.system.number.rawKey();
        await apiAt.query.system.number();
        expect(providerSend).toBeCalledWith('state_queryStorageAt', [[key], atHash]);

        await apiAt.call.metadata.metadata();
        expect(providerSend).toBeCalledWith('state_call', ['Metadata_metadata', '0x', atHash]);
      });

      it('should maintain proxy chain independence for events', async () => {
        const apiAt = await api.at('0x12345678');

        // Access multiple events - they should be independent
        const eventRefs = [
          apiAt.events.system.ExtrinsicSuccess,
          apiAt.events.system.ExtrinsicFailed,
          apiAt.events.system.CodeUpdated,
          apiAt.events.balances.Transfer,
        ];

        // Each should have independent metadata
        expect(eventRefs[0].meta.name).toEqual('ExtrinsicSuccess');
        expect(eventRefs[1].meta.name).toEqual('ExtrinsicFailed');
        expect(eventRefs[2].meta.name).toEqual('CodeUpdated');
        expect(eventRefs[3].meta.name).toEqual('Transfer');

        // Access them again in different order - should still work
        const eventRefs2 = [
          apiAt.events.system.ExtrinsicFailed,
          apiAt.events.system.ExtrinsicSuccess,
          apiAt.events.balances.Transfer,
        ];

        expect(eventRefs2[0].meta.name).toEqual('ExtrinsicFailed');
        expect(eventRefs2[1].meta.name).toEqual('ExtrinsicSuccess');
        expect(eventRefs2[2].meta.name).toEqual('Transfer');
      });

      it('should maintain proxy chain independence for errors', async () => {
        const apiAt = await api.at('0x12345678');

        // Access multiple errors - they should be independent
        const errorRefs = [
          apiAt.errors.system.InvalidSpecName,
          apiAt.errors.system.SpecVersionNeedsToIncrease,
          apiAt.errors.balances.InsufficientBalance,
        ];

        // Each should have independent metadata
        expect(errorRefs[0].meta.name).toEqual('InvalidSpecName');
        expect(errorRefs[1].meta.name).toEqual('SpecVersionNeedsToIncrease');
        expect(errorRefs[2].meta.name).toEqual('InsufficientBalance');
      });

      it('should query multiple storage items at a specific block', async () => {
        // Use an existing block hash that was already created
        const hash = '0x12345678'; // This hash is used in existing tests
        const apiAt = await api.at(hash);

        // Mock storage query functions
        const mockQueryFn1 = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };
        const mockQueryFn2 = {
          meta: { pallet: 'system', name: 'events' },
          rawKey: vi.fn().mockReturnValue('0x02'),
        };
        const mockQueryFn3 = {
          meta: { pallet: 'balances', name: 'totalIssuance' },
          rawKey: vi.fn().mockReturnValue('0x03'),
        };

        // Set up the spy before making the call
        const providerSend = vi.spyOn(provider, 'send');

        // Mock state_queryStorageAt response - it returns an array with changes
        const mockResults = [
          {
            block: hash,
            changes: [
              ['0x01', '0xvalue1'],
              ['0x02', '0xvalue2'],
              ['0x03', '0xvalue3'],
            ],
          },
        ];
        providerSend.mockResolvedValue(mockResults);

        // Mock QueryableStorage
        const mockDecodedValue1 = 42;
        const mockDecodedValue2 = ['event1', 'event2'];
        const mockDecodedValue3 = BigInt(1000000);

        // Use vi.spyOn to mock the QueryableStorage constructor and its decodeValue method
        const originalQueryableStorage = await import('../../storage/QueryableStorage.js').then(
          (m) => m.QueryableStorage,
        );

        vi.spyOn(originalQueryableStorage.prototype, 'decodeValue')
          .mockImplementationOnce(() => mockDecodedValue1)
          .mockImplementationOnce(() => mockDecodedValue2)
          .mockImplementationOnce(() => mockDecodedValue3);

        // Call queryMulti on the at() instance
        const result = await apiAt.queryMulti([
          { fn: mockQueryFn1 as any, args: [] },
          { fn: mockQueryFn2 as any, args: [] },
          { fn: mockQueryFn3 as any, args: [] },
        ]);

        // Verify rawKey was called
        expect(mockQueryFn1.rawKey).toHaveBeenCalled();
        expect(mockQueryFn2.rawKey).toHaveBeenCalled();
        expect(mockQueryFn3.rawKey).toHaveBeenCalled();

        // Verify state_queryStorageAt was called with the correct parameters and block hash
        expect(providerSend).toHaveBeenCalledWith('state_queryStorageAt', [['0x01', '0x02', '0x03'], hash]);

        // Verify the result contains the decoded values
        expect(result).toEqual([mockDecodedValue1, mockDecodedValue2, mockDecodedValue3]);
      });

      it('should handle empty query array at a specific block', async () => {
        const hash = '0x12345678'; // Use same hash as existing tests
        const apiAt = await api.at(hash);

        const result = await apiAt.queryMulti([]);
        expect(result).toEqual([]);
      });

      it('should handle errors from storage service at a specific block', async () => {
        const hash = '0x12345678';
        const apiAt = await api.at(hash);

        // Mock storage query function
        const mockQueryFn = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };

        // Set up the spy before making the call
        const providerSend = vi.spyOn(provider, 'send');

        // Mock state_queryStorageAt to throw an error
        const mockError = new Error('Storage query failed at block');
        providerSend.mockRejectedValue(mockError);

        // Call queryMulti and expect it to reject with the error
        await expect(apiAt.queryMulti([{ fn: mockQueryFn as any, args: [] }])).rejects.toThrow(mockError);

        // Restore the spy immediately to prevent affecting background operations
        providerSend.mockRestore();
      });

      it('should use cached api instance for queryMulti', async () => {
        const hash = '0x12345678';

        // First call to at()
        const apiAt1 = await api.at(hash);

        // Second call to at() with same hash
        const apiAt2 = await api.at(hash);

        // Should be the same instance (cached)
        expect(apiAt1).toBe(apiAt2);

        // Mock storage query functions
        const mockQueryFn = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };

        // Set up the spy
        const providerSend = vi.spyOn(provider, 'send');

        // Mock state_queryStorageAt response - it returns an array with changes
        providerSend.mockResolvedValue([
          {
            block: hash,
            changes: [['0x01', '0xvalue1']],
          },
        ]);

        // Mock QueryableStorage
        const originalQueryableStorage = await import('../../storage/QueryableStorage.js').then(
          (m) => m.QueryableStorage,
        );

        vi.spyOn(originalQueryableStorage.prototype, 'decodeValue').mockImplementationOnce(() => 42);

        // Call queryMulti on the cached instance
        const result = await apiAt2.queryMulti([{ fn: mockQueryFn as any, args: [] }]);

        expect(result).toEqual([42]);
        expect(providerSend).toHaveBeenCalledWith('state_queryStorageAt', [['0x01'], hash]);
      });

      it('should query multiple storage items with mixed types at a specific block', async () => {
        const hash = '0x12345678';
        const apiAt = await api.at(hash);

        // Mock storage query functions with different types
        const mockPlainQuery = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };
        const mockMapQuery = {
          meta: { pallet: 'system', name: 'account' },
          rawKey: vi.fn().mockReturnValue('0x02'),
        };
        const mockDoubleMapQuery = {
          meta: { pallet: 'assets', name: 'account' },
          rawKey: vi.fn().mockReturnValue('0x03'),
        };

        // Set up the spy
        const providerSend = vi.spyOn(provider, 'send');

        // Mock state_queryStorageAt response with mixed values (some null)
        const mockResults = [
          {
            block: hash,
            changes: [
              ['0x01', '0xvalue1'],
              ['0x02', null], // Storage item doesn't exist
              ['0x03', '0xvalue3'],
            ],
          },
        ];
        providerSend.mockResolvedValue(mockResults);

        // Mock QueryableStorage
        const originalQueryableStorage = await import('../../storage/QueryableStorage.js').then(
          (m) => m.QueryableStorage,
        );

        vi.spyOn(originalQueryableStorage.prototype, 'decodeValue').mockImplementation((raw) => {
          if (raw === '0xvalue1') return 100;
          if (raw === null || raw === undefined) return undefined; // Handle null/undefined storage
          if (raw === '0xvalue3') return { balance: BigInt(5000) };
          return undefined;
        });

        // Call queryMulti with mixed query types
        const result = await apiAt.queryMulti([
          { fn: mockPlainQuery as any, args: [] },
          { fn: mockMapQuery as any, args: ['0xalice'] },
          { fn: mockDoubleMapQuery as any, args: [1, '0xbob'] },
        ]);

        // Verify rawKey was called with proper arguments
        expect(mockPlainQuery.rawKey).toHaveBeenCalledWith();
        expect(mockMapQuery.rawKey).toHaveBeenCalledWith('0xalice');
        expect(mockDoubleMapQuery.rawKey).toHaveBeenCalledWith(1, '0xbob');

        // Verify the result handles null values properly (undefined is returned for non-existent storage)
        expect(result).toEqual([100, undefined, { balance: BigInt(5000) }]);
      });
    });

    describe('queryMulti', () => {
      it('should query multiple storage items', async () => {
        // Mock storage query functions
        const mockQueryFn1 = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };
        const mockQueryFn2 = {
          meta: { pallet: 'system', name: 'events' },
          rawKey: vi.fn().mockReturnValue('0x02'),
        };

        // Set up the spy before making the call
        const providerSend = vi.spyOn(api.provider, 'send');

        // Mock state_queryStorageAt response
        const mockChanges = [
          {
            changes: [
              ['0x01', '0xvalue1'],
              ['0x02', '0xvalue2'],
            ],
          },
        ];
        provider.setRpcRequest('state_queryStorageAt', () => mockChanges);

        // Mock QueryableStorage
        const mockDecodedValue1 = 42;
        const mockDecodedValue2 = ['event1', 'event2'];

        // Use vi.spyOn to mock the QueryableStorage constructor and its decodeValue method
        const originalQueryableStorage = await import('../../storage/QueryableStorage.js').then(
          (m) => m.QueryableStorage,
        );
        vi.spyOn(originalQueryableStorage.prototype, 'decodeValue')
          .mockImplementationOnce(() => mockDecodedValue1)
          .mockImplementationOnce(() => mockDecodedValue2);

        // Call queryMulti
        const result = await api.queryMulti([
          { fn: mockQueryFn1 as any, args: [] },
          { fn: mockQueryFn2 as any, args: [] },
        ]);

        // Verify rawKey was called
        expect(mockQueryFn1.rawKey).toHaveBeenCalled();
        expect(mockQueryFn2.rawKey).toHaveBeenCalled();

        // Verify state_queryStorageAt was called with the correct keys
        expect(providerSend).toHaveBeenCalledWith('state_queryStorageAt', [['0x01', '0x02']]);

        // Verify the result contains the decoded values
        expect(result).toEqual([mockDecodedValue1, mockDecodedValue2]);
      });

      it('should handle subscription-based queries', async () => {
        // Mock storage query functions
        const mockQueryFn1 = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };
        const mockQueryFn2 = {
          meta: { pallet: 'system', name: 'events' },
          rawKey: vi.fn().mockReturnValue('0x02'),
        };

        // Set up the spy before making the call
        const providerSend = vi.spyOn(api.provider, 'send');

        // Create a mock subscription ID
        const mockSubscriptionId = 'storage-sub-123';

        // Create a mock unsubscribe function
        const mockUnsub = vi.fn();

        // Mock the state_subscribeStorage RPC method to return the subscription ID
        provider.setRpcRequest('state_subscribeStorage', () => mockSubscriptionId);

        // Mock the state_unsubscribeStorage RPC method
        provider.setRpcRequest('state_unsubscribeStorage', () => {
          mockUnsub();
          return true;
        });

        // Mock QueryableStorage
        const mockDecodedValue1 = 42;
        const mockDecodedValue2 = ['event1', 'event2'];

        const originalQueryableStorage = await import('../../storage/QueryableStorage.js').then(
          (m) => m.QueryableStorage,
        );
        vi.spyOn(originalQueryableStorage.prototype, 'decodeValue').mockImplementation((raw) => {
          if (raw === '0xvalue1') return mockDecodedValue1;
          if (raw === '0xvalue2') return mockDecodedValue2;
          if (raw === '0xnewvalue1') return 43;
          if (raw === '0xnewvalue2') return ['event3', 'event4'];
          return undefined;
        });

        // Mock callback
        const callback = vi.fn();

        // Call queryMulti with subscription
        const unsub = await api.queryMulti(
          [
            { fn: mockQueryFn1 as any, args: [] },
            { fn: mockQueryFn2 as any, args: [] },
          ],
          callback,
        );

        // Verify state_subscribeStorage was called with the correct keys
        expect(providerSend).toHaveBeenCalledWith('state_subscribeStorage', expect.any(Array));

        // Simulate a change event by directly calling the callback registered in the provider
        const mockChangeSet = {
          changes: [
            ['0x01', '0xvalue1'],
            ['0x02', '0xvalue2'],
          ],
        };

        // Use the notify method to simulate a subscription update
        provider.notify(mockSubscriptionId, mockChangeSet);

        // Wait for the callback to be called
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Verify the callback was called with the decoded values
        expect(callback).toHaveBeenCalledWith([mockDecodedValue1, mockDecodedValue2]);

        // Simulate another change event with different values
        const mockChangeSet2 = {
          changes: [
            ['0x01', '0xnewvalue1'],
            ['0x02', '0xnewvalue2'],
          ],
        };

        // Reset the mock to check only the new call
        callback.mockReset();

        // Use the notify method to simulate another subscription update
        provider.notify(mockSubscriptionId, mockChangeSet2);

        // Wait for the callback to be called
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Verify the callback was called with the new decoded values
        expect(callback).toHaveBeenCalledWith([43, ['event3', 'event4']]);

        // Verify the unsubscribe function
        expect(typeof unsub).toBe('function');

        // Call the unsubscribe function
        await (unsub as Function)();

        // Verify the mock unsubscribe was called
        expect(mockUnsub).toHaveBeenCalledTimes(1);
      });

      it('should handle empty query array', async () => {
        const result = await api.queryMulti([]);
        expect(result).toEqual([]);
      });

      it('should handle errors from storage service', async () => {
        // Mock storage query functions
        const mockQueryFn = {
          meta: { pallet: 'system', name: 'number' },
          rawKey: vi.fn().mockReturnValue('0x01'),
        };

        // Mock state_queryStorageAt to throw an error
        const mockError = new Error('Storage query failed');
        provider.setRpcRequest('state_queryStorageAt', () => {
          throw mockError;
        });

        // Call queryMulti and expect it to reject with the error
        await expect(api.queryMulti([{ fn: mockQueryFn as any, args: [] }])).rejects.toThrow(mockError);
      });
    });

    describe('runtime versions', () => {
      it('should emit runtimeUpgraded event', async () => {
        const originalRuntime = api.runtimeVersion;
        const nextRuntime = { ...MockedRuntimeVersion, specVersion: originalRuntime.specVersion + 1 } as RuntimeVersion;

        // Mock state_getRuntimeVersion to return the new runtime version when called with the block hash
        provider.setRpcRequests({
          state_getRuntimeVersion: async (params) => {
            // If called with a block hash parameter, return the new runtime version
            if (params && params.length > 0) {
              return nextRuntime;
            }
            // Otherwise return the original runtime
            return MockedRuntimeVersion;
          },
        });

        setTimeout(() => {
          // Send a header with RuntimeEnvironmentUpdated digest
          const header = {
            parentHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
            number: 100,
            stateRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
            extrinsicsRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
            digest: { logs: [{ type: 'RuntimeEnvironmentUpdated' }] },
          };
          // Encode the header before sending
          const encodedHeader = u8aToHex($Header.tryEncode(header));
          provider.notify('new-heads-subscription-id', encodedHeader);
        }, 100);

        await new Promise<void>((resolve, reject) => {
          api.on('runtimeUpgraded', (newRuntime, at) => {
            try {
              expect(nextRuntime.specVersion).toEqual(newRuntime.specVersion);
              expect(at).toBeDefined();
              expectTypeOf(at.hash).toBeString();
              expectTypeOf(at.number).toBeNumber();
              resolve();
            } catch (e) {
              reject(e);
            }
          });
        });

        expect(nextRuntime.specVersion).toEqual(api.runtimeVersion.specVersion);
        expect(nextRuntime.specVersion).toEqual(originalRuntime.specVersion + 1);
      });

      it('getRuntimeVersion should return the latest version', async () => {
        const originalRuntime = api.runtimeVersion;
        const nextRuntime = { ...MockedRuntimeVersion, specVersion: originalRuntime.specVersion + 1 } as RuntimeVersion;

        provider.setRpcRequests({
          state_call: async (params) => {
            return new Promise<HexString>((resolve) => {
              setTimeout(() => {
                if (params[0] === 'Metadata_metadata_at_version') {
                  resolve(staticSubstrateV15);
                } else {
                  resolve('0x');
                }
              }, 300);
            });
          },
          state_getRuntimeVersion: async (params) => {
            // If called with a block hash parameter, return the new runtime version
            if (params && params.length > 0) {
              return nextRuntime;
            }
            // Otherwise return the original runtime
            return MockedRuntimeVersion;
          },
        });

        // Send a header with RuntimeEnvironmentUpdated digest
        const header = {
          parentHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
          number: 100,
          stateRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
          extrinsicsRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
          digest: { logs: [{ type: 'RuntimeEnvironmentUpdated' }] },
        };
        // Encode the header before sending
        const encodedHeader = u8aToHex($Header.tryEncode(header));
        provider.notify('new-heads-subscription-id', encodedHeader);

        const newVersion = await new Promise<SubstrateRuntimeVersion>((resolve) => {
          setTimeout(async () => {
            resolve(await api.getRuntimeVersion());
          }, 500);
        });

        expect(originalRuntime.specVersion + 1).toEqual(newVersion.specVersion);
      });

      describe('runtime upgrade check fails', () => {
        let unhandled: unknown[];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);

        beforeEach(() => {
          unhandled = [];
          process.on('unhandledRejection', onUnhandled);
        });

        afterEach(() => {
          process.off('unhandledRejection', onUnhandled);
        });

        const notifyBestBlock = (number: number, runtimeUpgraded: boolean) => {
          const header = {
            parentHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
            number,
            stateRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
            extrinsicsRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
            digest: { logs: runtimeUpgraded ? [{ type: 'RuntimeEnvironmentUpdated' }] : [] },
          };

          provider.notify('new-heads-subscription-id', u8aToHex($Header.tryEncode(header)));
        };

        it('should retry on the next best blocks if fetching the runtime version fails', async () => {
          const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
          const originalRuntime = api.runtimeVersion;
          const nextRuntime = {
            ...MockedRuntimeVersion,
            specVersion: originalRuntime.specVersion + 1,
          } as RuntimeVersion;

          // The first request lands on a node that has not imported the upgrade block yet
          const atBlockRequests: HexString[] = [];
          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => {
              if (!params?.length) return MockedRuntimeVersion;

              atBlockRequests.push(params[0]);
              if (atBlockRequests.length === 1) {
                throw new Error('Api called for an unknown Block: Header was not found in the database');
              }

              return nextRuntime;
            },
          });

          const upgradedAt: number[] = [];
          api.on('runtimeUpgraded', (_, at) => {
            upgradedAt.push(at.number);
          });

          notifyBestBlock(100, true);
          await vi.waitFor(() => expect(atBlockRequests).toHaveLength(1));
          await waitFor(20);

          expect(unhandled).toEqual([]);
          expect(warnSpy).toHaveBeenCalledTimes(1);
          expect(api.runtimeVersion.specVersion).toEqual(originalRuntime.specVersion);

          // The next best block has no runtime upgrade digest, the check runs again there
          notifyBestBlock(101, false);
          await vi.waitFor(() => expect(upgradedAt).toEqual([101]));
          expect(api.runtimeVersion.specVersion).toEqual(nextRuntime.specVersion);

          // Once the upgrade is applied, the following best blocks are not checked anymore
          notifyBestBlock(102, false);
          await waitFor(20);
          expect(atBlockRequests).toHaveLength(2);
        });

        it('should retry on the next best blocks if fetching the new metadata fails', async () => {
          const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
          const originalRuntime = api.runtimeVersion;
          const nextRuntime = {
            ...MockedRuntimeVersion,
            specVersion: originalRuntime.specVersion + 1,
          } as RuntimeVersion;

          let metadataAvailable = false;
          let metadataRequests = 0;
          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => (params?.length ? nextRuntime : MockedRuntimeVersion),
            state_call: async () => {
              metadataRequests += 1;
              if (!metadataAvailable) throw new Error('Metadata is not available');

              return '0x';
            },
          });

          notifyBestBlock(100, true);
          await vi.waitFor(() => expect(metadataRequests).toBeGreaterThan(0));
          await waitFor(20);

          expect(unhandled).toEqual([]);
          expect(warnSpy).toHaveBeenCalledTimes(1);
          // Rolled back, so the retry detects the change again
          expect(api.runtimeVersion.specVersion).toEqual(originalRuntime.specVersion);

          // The upgrade is still in progress, getRuntimeVersion() waits for it
          let newVersion: SubstrateRuntimeVersion | undefined;
          const pending = api.getRuntimeVersion().then((version) => (newVersion = version));
          await waitFor(20);
          expect(newVersion).toBeUndefined();

          metadataAvailable = true;
          notifyBestBlock(101, false);
          await pending;

          expect(newVersion?.specVersion).toEqual(nextRuntime.specVersion);
          expect(api.runtimeVersion.specVersion).toEqual(nextRuntime.specVersion);
        });

        it('should not warn or leak pending state when disconnected during an in-flight check', async () => {
          const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
          const rpcGate = deferred<RuntimeVersion>();

          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => {
              if (!params?.[0]) return MockedRuntimeVersion;
              return rpcGate.promise;
            },
          });

          notifyBestBlock(100, true);
          await waitFor(20);

          await api.disconnect();

          // Late RPC resolves after disconnect/cleanUp
          rpcGate.resolve({
            ...MockedRuntimeVersion,
            specVersion: MockedRuntimeVersion.specVersion + 1,
          } as RuntimeVersion);
          await waitFor(20);

          expect(unhandled).toEqual([]);
          expect(warnSpy).not.toHaveBeenCalled();

          // Reconnecting the same instance starts with fresh state: non-upgrade blocks are not checked
          const atBlockRequests: HexString[] = [];
          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => {
              if (!params?.[0]) return MockedRuntimeVersion;
              atBlockRequests.push(params[0]);
              return MockedRuntimeVersion;
            },
          });

          await api.connect();
          notifyBestBlock(101, false);
          await waitFor(20);
          expect(atBlockRequests).toEqual([]);
        });

        it('should clean up pending check even when disconnected while reconnecting', async () => {
          const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
          const rpcGate = deferred<RuntimeVersion>();

          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => {
              if (!params?.[0]) return MockedRuntimeVersion;
              return rpcGate.promise;
            },
          });

          notifyBestBlock(100, true);
          await waitFor(20);

          // Disconnecting while reconnecting skips beforeDisconnect(); cleanUp() must still mark done
          // and must not send `chain_unsubscribeNewHeads` on an already-disconnected provider
          const providerSendSpy = vi.spyOn(provider, 'send');
          provider.setStatus('reconnecting');
          await api.disconnect();

          expect(providerSendSpy).not.toHaveBeenCalledWith('chain_unsubscribeNewHeads', expect.anything());

          rpcGate.reject(new Error('disconnected'));
          await waitFor(20);

          expect(unhandled).toEqual([]);
          expect(warnSpy).not.toHaveBeenCalled();

          // Reconnecting the same instance must not trigger a spurious upgrade check
          const atBlockRequests: HexString[] = [];
          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => {
              if (!params?.[0]) return MockedRuntimeVersion;
              atBlockRequests.push(params[0]);
              return MockedRuntimeVersion;
            },
          });

          await api.connect();
          notifyBestBlock(101, false);
          await waitFor(20);
          expect(atBlockRequests).toEqual([]);
        });

        it('should reject pending getRuntimeVersion() on disconnect instead of hanging', async () => {
          vi.spyOn(console, 'warn').mockImplementation(() => {});
          const nextRuntime = {
            ...MockedRuntimeVersion,
            specVersion: api.runtimeVersion.specVersion + 1,
          } as RuntimeVersion;

          let metadataRequests = 0;
          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => (params?.[0] ? nextRuntime : MockedRuntimeVersion),
            state_call: async () => {
              metadataRequests += 1;
              throw new Error('Metadata is not available');
            },
          });

          notifyBestBlock(100, true);
          await vi.waitFor(() => expect(metadataRequests).toBeGreaterThan(0));
          await waitFor(20);

          const pending = api.getRuntimeVersion();
          await api.disconnect();

          await expect(pending).rejects.toThrow('Make sure to call `.connect()` method first');
          expect(unhandled).toEqual([]);
        });

        it('should release waiting getRuntimeVersion() immediately when reconnection applies the upgrade', async () => {
          vi.spyOn(console, 'warn').mockImplementation(() => {});
          const nextRuntime = {
            ...MockedRuntimeVersion,
            specVersion: api.runtimeVersion.specVersion + 1,
          } as RuntimeVersion;

          let metadataAvailable = false;
          let metadataRequests = 0;
          provider.setRpcRequests({
            state_getRuntimeVersion: async () => nextRuntime,
            state_call: async () => {
              metadataRequests += 1;
              if (!metadataAvailable) throw new Error('Metadata is not available');
              return '0x';
            },
          });

          notifyBestBlock(100, true);
          await vi.waitFor(() => expect(metadataRequests).toBeGreaterThan(0));
          await waitFor(20);

          const pending = api.getRuntimeVersion();

          // Reconnect applies the new runtime version & metadata before any new block arrives
          metadataAvailable = true;
          provider.setStatus('disconnected');
          provider.setStatus('connected');

          const resolved = await pending;
          expect(resolved.specVersion).toEqual(nextRuntime.specVersion);
          expect(unhandled).toEqual([]);
        });

        it('should not pre-mutate _runtimeVersion during reconnect metadata fetch', async () => {
          const originalRuntime = api.runtimeVersion;
          const nextRuntime = {
            ...MockedRuntimeVersion,
            specVersion: originalRuntime.specVersion + 1,
          } as RuntimeVersion;

          const firstMetaGate = deferred<HexString>();
          let metaCalls = 0;
          provider.setRpcRequests({
            state_getRuntimeVersion: async () => nextRuntime,
            state_call: async () => {
              metaCalls += 1;
              if (metaCalls === 1) return firstMetaGate.promise;
              return '0x';
            },
          });

          // First reconnect stalls in fetchMetadata
          provider.setStatus('disconnected');
          provider.setStatus('connected');
          await vi.waitFor(() => expect(metaCalls).toBe(1));

          // _runtimeVersion must still be originalRuntime while metadata is in flight
          expect(api.runtimeVersion.specVersion).toEqual(originalRuntime.specVersion);

          // A second reconnect while the first fetchMetadata is stalled must still see the specVersion change
          let readyCount = 0;
          api.on('ready', () => {
            readyCount += 1;
          });
          const ready = new Promise<void>((resolve) => api.once('ready', () => resolve()));
          provider.setStatus('disconnected');
          provider.setStatus('connected');
          await ready;

          expect(metaCalls).toBeGreaterThanOrEqual(2);
          expect(api.runtimeVersion.specVersion).toEqual(nextRuntime.specVersion);

          firstMetaGate.resolve('0x');
          await waitFor(20);
          expect(readyCount).toBe(1);
          expect(unhandled).toEqual([]);
        });

        it('should pass block hash to state_getMetadata fallback during runtime upgrade', async () => {
          const nextRuntime = {
            ...MockedRuntimeVersion,
            specVersion: api.runtimeVersion.specVersion + 1,
          } as RuntimeVersion;

          const stateGetMetadataCalls: unknown[][] = [];
          const defaultGetMetadata = provider.rpcRequests.state_getMetadata;
          provider.setRpcRequests({
            state_getRuntimeVersion: async (params) => (params?.[0] ? nextRuntime : MockedRuntimeVersion),
            state_call: async (params) => {
              if (params[0] === 'Metadata_metadata_versions') {
                // Compact len 1 + u32 LE 15
                return '0x040f000000';
              }
              throw new Error('Metadata_metadata_at_version failed');
            },
            state_getMetadata: async (params) => {
              stateGetMetadataCalls.push(params);
              return defaultGetMetadata(params);
            },
          });

          const upgradedBlock = new Promise<HexString>((resolve) => {
            api.once('runtimeUpgraded', (_, at) => resolve(at.hash));
          });

          notifyBestBlock(100, true);
          const hash = await upgradedBlock;

          expect(stateGetMetadataCalls).toEqual([[hash]]);
          expect(unhandled).toEqual([]);
        });

        it('should still emit ready on reconnect when an in-band runtime upgrade commits first on the same connection', async () => {
          const v2Runtime = {
            ...MockedRuntimeVersion,
            specVersion: api.runtimeVersion.specVersion + 1,
          } as RuntimeVersion;

          const cacheGetStarted = deferred<void>();
          const cacheGetGate = deferred<string | null>();
          const cacheStorage = {
            get: async () => {
              cacheGetStarted.resolve();
              return cacheGetGate.promise;
            },
            set: async (_k: string, v: string) => v,
            remove: async () => {},
            clear: async () => {},
            length: async () => 0,
            keys: async () => [],
          };

          (api as any)._options.cacheMetadata = true;
          (api as any)._options.cacheStorage = cacheStorage;
          (api as any)._localCache = cacheStorage;

          provider.setRpcRequests({
            state_getRuntimeVersion: async () => v2Runtime,
            state_call: async (params) => {
              if (params[0] === 'Metadata_metadata_versions') {
                return '0x0410000000';
              }
              throw new Error('force state_getMetadata fallback');
            },
            state_getMetadata: async () => westendMetadataV16,
          });

          let readyCount = 0;
          const ready = new Promise<void>((resolve) => {
            api.on('ready', () => {
              readyCount += 1;
              resolve();
            });
          });
          const upgraded = new Promise<void>((resolve) => api.once('runtimeUpgraded', () => resolve()));

          // Single reconnect pauses inside setupMetadata's cache lookup
          provider.setStatus('disconnected');
          provider.setStatus('connected');
          await cacheGetStarted.promise;

          // An in-band runtime upgrade on this same connection commits v2 (V16) first
          notifyBestBlock(100, true);
          await upgraded;
          expect(api.runtimeVersion.specVersion).toBe(v2Runtime.specVersion);
          expect(api.metadata.version).toBe('V16');

          // Now release reconnect's cache lookup with older V15 metadata
          cacheGetGate.resolve(unwrapOpaqueMetadata(staticSubstrateV15));
          await ready;

          // Reconnect must still emit 'ready' without overwriting the V16 metadata committed in-band
          expect(readyCount).toBe(1);
          expect(api.runtimeVersion.specVersion).toBe(v2Runtime.specVersion);
          expect(api.metadata.version).toBe('V16');
          expect(unhandled).toEqual([]);
        });

        it('should not repopulate _metadata or _registry when disconnect() runs during async hasher fallback detection', async () => {
          const initProvider = new MockProvider();
          const finalizedHeadStarted = deferred<void>();
          const finalizedHeadGate = deferred<HexString>();
          initProvider.setRpcRequests({
            chain_getFinalizedHead: () => {
              finalizedHeadStarted.resolve();
              return finalizedHeadGate.promise;
            },
          });

          const client = new LegacyClient({ provider: initProvider });
          const connectPromise = client.connect();
          await finalizedHeadStarted.promise;

          // Disconnect while detectHasher() is awaiting chain_getFinalizedHead()
          await client.disconnect();

          // Resolving (or rejecting) the stale hasher lookup must not repopulate _metadata or _registry
          finalizedHeadGate.resolve('0x0000000000000000000000000000000000000000000000000000000000000000');
          await waitFor(30);

          expect((client as any)._metadata).toBeUndefined();
          expect((client as any)._registry).toBeUndefined();
          expect((client as any)._runtimeVersion).toBeUndefined();
          expect(unhandled).toEqual([]);
          expect(connectPromise).toBeInstanceOf(Promise);
        });
      });
    });
  });

  describe('cache enabled', () => {
    let api: LegacyClient;
    beforeEach(async () => {
      api = await LegacyClient.new({ provider: new MockProvider(), cacheMetadata: true });
    });

    afterEach(async () => {
      if (api) {
        await api.clearCache();
        await api.disconnect();
      }
      vi.restoreAllMocks();
    });

    it('should load metadata from cache', async () => {
      const provider = new MockProvider();
      const providerSendSpy = vi.spyOn(provider, 'send');
      const newApi = await LegacyClient.new({ provider, cacheMetadata: true });

      expect(providerSendSpy).not.toBeCalledWith('state_getMetadata', []);
      expect(newApi.metadata).toBeDefined();
    });

    it("should refetch metadata if it's outdated", async () => {
      const provider = new MockProvider();

      // Upgrade runtime version
      provider.setRpcRequest(
        'state_getRuntimeVersion',
        () => ({ ...MockedRuntimeVersion, specVersion: 2 }) as RuntimeVersion,
      );

      const providerSendSpy = vi.spyOn(provider, 'send');
      const newApi = await LegacyClient.new({ provider, cacheMetadata: true });

      expect(providerSendSpy).toBeCalledWith('state_getMetadata', []);
      expect(newApi.metadata).toBeDefined();
      expect(newApi.currentMetadataKey).toEqual(
        `RAW_META/0x0000000000000000000000000000000000000000000000000000000000000000/2`,
      );
    });
  });

  describe('not throwOnUnknownApi', () => {
    let api: LegacyClient;
    beforeEach(async () => {
      api = await LegacyClient.new({ provider: new MockProvider(), throwOnUnknownApi: false });
    });

    afterEach(async () => {
      api && (await api.disconnect());
    });

    it('should return undefined for unknown constants', () => {
      expect(api.consts.palletName.notFound).toBeUndefined();
      expect(api.consts.system.notFound).toBeUndefined();
    });

    it('should return undefined if storage query entry not found', () => {
      expect(api.query.palletName.notFound).toBeUndefined();
      expect(api.query.system.notFound).toBeUndefined();
    });

    it('should return undefined if event not found', () => {
      expect(api.events.palletName.notFound).toBeUndefined();
      expect(api.events.system.notFound).toBeUndefined();
    });

    it('should return undefined if error not found', () => {
      expect(api.errors.palletName.notFound).toBeUndefined();
      expect(api.errors.system.notFound).toBeUndefined();
    });

    it('should return undefined if tx not found', async () => {
      expect(api.tx.system.notFound).toBeUndefined();
      expect(api.tx.notFound.notFound).toBeUndefined();
    });
  });

  describe('reconnection behavior', () => {
    let provider: MockProvider;

    beforeEach(() => {
      provider = new MockProvider();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
    });

    it('should fetch all required data on first initialization', async () => {
      const providerSendSpy = vi.spyOn(provider, 'send');

      const api = await LegacyClient.new({ provider });

      // Verify that all required RPC methods were called for first initialization
      expect(providerSendSpy).toHaveBeenCalledWith('chain_getBlockHash', [0]);

      // state_getRuntimeVersion is called with undefined as the block hash parameter
      const runtimeVersionCalls = providerSendSpy.mock.calls.filter((call) => call[0] === 'state_getRuntimeVersion');
      expect(runtimeVersionCalls.length).toBeGreaterThan(0);

      // Verify genesis hash, runtime version, and metadata were initialized
      expect(api.genesisHash).toBeDefined();
      expect(api.runtimeVersion).toBeDefined();
      expect(api.metadata).toBeDefined();
      expect(api.metadata.version).toEqual('V15');

      await api.disconnect();
    });

    it('should skip metadata fetch on second client with cached data and same spec version', async () => {
      // First client - this will cache the metadata
      const api1 = await LegacyClient.new({ provider, cacheMetadata: true });
      const specVersion1 = api1.runtimeVersion.specVersion;

      await api1.disconnect();

      // Create spy for second client
      const providerSendSpy = vi.spyOn(provider, 'send');

      // Second client with same spec version - should use cached metadata
      const api2 = await LegacyClient.new({ provider, cacheMetadata: true });

      // Verify genesis hash and runtime version were still fetched
      expect(providerSendSpy).toHaveBeenCalledWith('chain_getBlockHash', [0]);
      const runtimeVersionCalls = providerSendSpy.mock.calls.filter((call) => call[0] === 'state_getRuntimeVersion');
      expect(runtimeVersionCalls.length).toBeGreaterThan(0);

      // Verify metadata was NOT re-fetched (loaded from cache)
      expect(providerSendSpy).not.toHaveBeenCalledWith('state_getMetadata', []);

      // Verify spec version is the same
      expect(api2.runtimeVersion.specVersion).toBe(specVersion1);

      await api2.clearCache();
      await api2.disconnect();
    });

    it('should refetch metadata when spec version changes', async () => {
      // First client with initial spec version
      const api1 = await LegacyClient.new({ provider, cacheMetadata: true });
      const initialSpecVersion = api1.runtimeVersion.specVersion;

      await api1.disconnect();

      // Mock provider to return new spec version
      const newSpecVersion = initialSpecVersion + 1;
      provider.setRpcRequest(
        'state_getRuntimeVersion',
        () =>
          ({
            ...MockedRuntimeVersion,
            specVersion: newSpecVersion,
          }) as RuntimeVersion,
      );

      // Create spy for second client
      const providerSendSpy = vi.spyOn(provider, 'send');

      // Second client with different spec version - should fetch new metadata
      const api2 = await LegacyClient.new({ provider, cacheMetadata: true });

      // Verify runtime version was fetched
      const runtimeVersionCalls = providerSendSpy.mock.calls.filter((call) => call[0] === 'state_getRuntimeVersion');
      expect(runtimeVersionCalls.length).toBeGreaterThan(0);

      // Verify metadata was re-fetched because spec version changed
      expect(providerSendSpy).toHaveBeenCalledWith('state_getMetadata', []);

      // Verify the new spec version is set
      expect(api2.runtimeVersion.specVersion).toBe(newSpecVersion);

      await api2.clearCache();
      await api2.disconnect();
    });

    it('should load upgraded metadata from local cache on reconnect without fetching over RPC', async () => {
      const store = new Map<string, string>();
      const cacheStorage = {
        get: async (k: string) => store.get(k) ?? null,
        set: async (k: string, v: string) => {
          store.set(k, v);
          return v;
        },
        remove: async (k: string) => {
          store.delete(k);
        },
        clear: async () => {
          store.clear();
        },
        length: async () => store.size,
        keys: async () => Array.from(store.keys()),
      };

      const api = await LegacyClient.new({ provider, cacheMetadata: true, cacheStorage });
      expect(api.metadata.version).toBe('V15');
      const newSpecVersion = api.runtimeVersion.specVersion + 1;

      // Pre-populate the cache entry for the upgraded spec version with distinct V16 metadata
      const newKey = `RAW_META/${api.genesisHash}/${newSpecVersion}`;
      store.set(newKey, westendMetadataV16);

      provider.setRpcRequest(
        'state_getRuntimeVersion',
        () => ({ ...MockedRuntimeVersion, specVersion: newSpecVersion }) as RuntimeVersion,
      );

      const cacheGetSpy = vi.spyOn(cacheStorage, 'get');
      const providerSendSpy = vi.spyOn(provider, 'send');
      const ready = new Promise<void>((resolve) => api.once('ready', () => resolve()));

      provider.setStatus('disconnected');
      provider.setStatus('connected');
      await ready;

      expect(api.runtimeVersion.specVersion).toBe(newSpecVersion);
      expect(cacheGetSpy).toHaveBeenCalledWith(newKey);
      expect(api.metadata.version).toBe('V16');
      expect(providerSendSpy).not.toHaveBeenCalledWith('state_call', expect.anything());
      expect(providerSendSpy).not.toHaveBeenCalledWith('state_getMetadata', expect.anything());

      await api.disconnect();
    });
  });

  describe('hasher detection', () => {
    let provider: MockProvider;
    let api: LegacyClient;

    beforeEach(() => {
      provider = new MockProvider();
    });

    afterEach(async () => {
      if (api) {
        await api.disconnect();
      }
      vi.restoreAllMocks();
    });

    it('should detect hasher from V16 metadata', async () => {
      // V16 metadata has Hashing associatedType in System pallet
      // So hasher should be detected from metadata directly (no fallback RPC calls needed)

      // Create provider with V16 metadata
      provider = new MockProvider(MockedRuntimeVersion, westendMetadataV16);

      // Spy on RPC calls to verify fallback is NOT triggered
      const providerSendSpy = vi.spyOn(provider, 'send');

      api = await LegacyClient.new({ provider });

      // Registry should be initialized
      expect(api.registry).toBeDefined();

      // Verify hasher detection from metadata worked
      // Westend V16 uses blake2_256
      const testData = new Uint8Array([1, 2, 3, 4, 5]);
      const hash = api.registry.hash(testData);
      const expectedHash = blake2_256(testData);
      expect(hash).toEqual(expectedHash);

      // Verify fallback RPC calls were NOT made (because metadata detection succeeded)
      expect(providerSendSpy).not.toHaveBeenCalledWith('chain_getFinalizedHead', expect.anything());
      expect(providerSendSpy).not.toHaveBeenCalledWith('chain_getHeader', expect.anything());
    });

    it('should fallback to block header detection for V15 metadata', async () => {
      // V15 metadata doesn't have Hashing associatedType in System pallet
      // So detection should fallback to fetching finalized block header

      // Create a test header with known hash
      const testHeader: Header = {
        parentHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        number: 1,
        stateRoot: '0x1111111111111111111111111111111111111111111111111111111111111111',
        extrinsicsRoot: '0x2222222222222222222222222222222222222222222222222222222222222222',
        digest: { logs: [] },
      };

      // Encode header and compute its blake2_256 hash
      const encodedHeader = $Header.tryEncode(testHeader);
      const expectedHash = u8aToHex(blake2_256(encodedHeader));

      // Spy on RPC calls to verify fallback is triggered
      const providerSendSpy = vi.spyOn(provider, 'send');

      // Mock the RPC calls for fallback detection
      provider.setRpcRequests({
        chain_getFinalizedHead: () => expectedHash,
        chain_getHeader: () => testHeader,
      });

      // Note: MockProvider returns staticSubstrateV15 by default for state_getMetadata
      // which is V15 metadata without Hashing associatedType
      api = await LegacyClient.new({ provider });

      // Registry should be initialized
      expect(api.registry).toBeDefined();

      // Verify fallback RPC calls were made
      expect(providerSendSpy).toHaveBeenCalledWith('chain_getFinalizedHead', []);
      expect(providerSendSpy).toHaveBeenCalledWith('chain_getHeader', [expectedHash]);

      // Verify that the detected hasher works correctly
      // by hashing the same header and checking if it matches
      const computedHash = api.registry.hashAsHex(encodedHeader);
      expect(computedHash).toBe(expectedHash);
    });

    it('should use user-provided hasher instead of detecting', async () => {
      // Spy on keccak_256 to verify it's actually called
      const hasherSpy = vi.fn(keccak_256);

      api = await LegacyClient.new({
        provider,
        hasher: hasherSpy,
      });

      // Should skip hasher detection entirely and use user-provided hasher
      expect(api.registry).toBeDefined();

      // Test that the hasher is actually used
      const testData = new Uint8Array([1, 2, 3, 4, 5]);
      const hash = api.registry.hash(testData);

      // Verify the spy was called with the test data
      expect(hasherSpy).toHaveBeenCalledWith(testData);
      expect(hash).toEqual(keccak_256(testData));
    });

    it('should use hasher in at() instance', async () => {
      api = await LegacyClient.new({ provider });

      provider.setRpcRequest('state_getStorage', () => u8aToHex($.u32.encode(123)));

      const apiAt = await api.at('0x12345678');

      // apiAt should have a registry using the hasher
      expect(apiAt.registry).toBeDefined();
      expect(apiAt.atBlockHash).toEqual('0x12345678');

      // Verify the hasher actually works in at() instance
      const testData = new Uint8Array([1, 2, 3, 4, 5]);
      const hash = apiAt.registry.hash(testData);
      const expectedHash = blake2_256(testData); // Default hasher is blake2_256

      expect(hash).toEqual(expectedHash);
    });

    it('should use user-provided hasher in at() instance', async () => {
      // Spy on keccak_256 to verify it's used in at() instance
      const hasherSpy = vi.fn(keccak_256);

      api = await LegacyClient.new({
        provider,
        hasher: hasherSpy,
      });

      provider.setRpcRequest('state_getStorage', () => u8aToHex($.u32.encode(123)));

      const apiAt = await api.at('0x12345678');

      // apiAt should have a registry using the user-provided hasher
      expect(apiAt.registry).toBeDefined();
      expect(apiAt.atBlockHash).toEqual('0x12345678');

      // Verify the user-provided hasher is actually used in at() instance
      const testData = new Uint8Array([1, 2, 3, 4, 5]);
      const hash = apiAt.registry.hash(testData);

      // Verify the spy was called with the test data
      expect(hasherSpy).toHaveBeenCalledWith(testData);
      expect(hash).toEqual(keccak_256(testData));
    });
  });
});
