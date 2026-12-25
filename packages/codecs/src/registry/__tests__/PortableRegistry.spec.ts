import * as $ from '@dedot/shape';
import { assert } from '@dedot/utils';
import * as util from 'util';
import { beforeEach, describe, expect, it } from 'vitest';
import kusamaMetadataV14 from '../../extrinsic/__tests__/kusama-hex.js';
import staticSubstrateV15 from '../../metadata/__tests__/substrate-v15-hex.js';
import { $Metadata, unwrapOpaqueMetadata } from '../../metadata/index.js';
import { PortableRegistry } from '../PortableRegistry.js';

// Pallet index 10 with error index 4 resolves to a different pallet error in each runtime
const cases = [
  {
    name: 'Kusama V14',
    rawMetadata: kusamaMetadataV14,
    expectedError: { pallet: 'Grandpa', name: 'InvalidKeyOwnershipProof' },
  },
  {
    name: 'Substrate V15',
    rawMetadata: unwrapOpaqueMetadata(staticSubstrateV15),
    expectedError: { pallet: 'ElectionProviderMultiPhase', name: 'SignedCannotPayDeposit' },
  },
];

describe('PortableRegistry', () => {
  describe.each(cases)('with metadata ($name)', ({ rawMetadata, expectedError }) => {
    const metadata = $Metadata.tryDecode(rawMetadata);
    let registry: PortableRegistry;

    beforeEach(() => {
      registry = new PortableRegistry(metadata.latest);
    });

    it('should have metadata', () => {
      expect(registry.metadata).toBeDefined();
    });

    describe('findCodec', () => {
      it('should find existing codec', () => {
        expect(util.inspect(registry.findCodec(1))).toEqual('$.hex($.sizedUint8Array(32))');
        expect(registry.findCodec(2)).toEqual($.u8);
        expect(registry.findCodec(4)).toEqual($.u32);
      });

      it('should throw error for non-existing codec type id', () => {
        expect(() => registry.findCodec(1_000_000)).toThrowError('Cannot find portable type for id: 1000000');
      });
    });

    describe('findType', () => {
      it('should find existing codec type', () => {
        expect(registry.findType(1)).toMatchObject({
          id: 1,
          typeDef: { type: 'SizedVec', value: { len: 32, typeParam: 2 } },
        });

        expect(registry.findType(2)).toMatchObject({
          id: 2,
          typeDef: { type: 'Primitive', value: { kind: 'u8' } },
        });

        expect(registry.findType(4)).toMatchObject({
          id: 4,
          typeDef: { type: 'Primitive', value: { kind: 'u32' } },
        });
      });

      it('should throw error for non-existing codec type id', () => {
        expect(() => registry.findType(1_000_000)).toThrowError('Cannot find portable type for id: 1000000');
      });
    });

    describe('findErrorMeta', () => {
      it('should return undefined for non-module dispatch error', () => {
        const dispatchError = { type: 'Other' } as any;
        expect(registry.findErrorMeta(dispatchError)).toBeUndefined();
      });

      it('should return error metadata for a valid module error', () => {
        const moduleError = { index: 10, error: '0x04000000' as const }; // PalletId 10, ErrorId 4
        const errorMeta = registry.findErrorMeta(moduleError);

        expect(errorMeta).toBeDefined();
        expect(errorMeta!.pallet).toEqual(expectedError.pallet);
        expect(errorMeta!.name).toEqual(expectedError.name);
      });

      it('should return undefined for a non-existent pallet index', () => {
        const moduleError = { index: 999, error: '0x00' as const };
        expect(registry.findErrorMeta(moduleError)).toBeUndefined();
      });

      it('should return undefined for a non-existent error index within a pallet', () => {
        const moduleError = { index: 10, error: '0x99' as const };
        expect(registry.findErrorMeta(moduleError)).toBeUndefined();
      });
    });

    // Since polkadot-sdk stable2612, `Box<CachedCall<RuntimeCall>>` call params point to
    // a second copy of `RuntimeCall` which has its own type id in the metadata
    describe('duplicated RuntimeCall', () => {
      const RAW_ORIGIN_ROOT = { type: 'System', value: { type: 'Root' } };
      const remark = { pallet: 'System', palletCall: { name: 'Remark', params: { remark: '0x00' } } };
      const dispatchAs = {
        pallet: 'Utility',
        palletCall: { name: 'DispatchAs', params: { asOrigin: RAW_ORIGIN_ROOT, call: remark } },
      };

      const duplicateRuntimeCall = () => {
        const latest = $Metadata.tryDecode(rawMetadata).latest;
        const { callTypeId } = latest.extrinsic;
        const duplicatedId = latest.types.length;
        const duplicated = { ...structuredClone(latest.types[callTypeId]), id: duplicatedId };
        latest.types.push(duplicated);

        const utilityCalls = latest.types[latest.pallets.find((p) => p.name === 'Utility')!.calls!.typeId].typeDef;
        assert(utilityCalls.type === 'Enum');
        const callField = utilityCalls.value.members
          .find((m) => m.name === 'dispatch_as')!
          .fields.find((f) => f.name === 'call')!;
        expect(callField.typeId).toEqual(callTypeId);
        callField.typeId = duplicatedId;

        return { latest, callTypeId, duplicated };
      };

      it('should use the same enum options for all copies', () => {
        const { latest, callTypeId, duplicated } = duplicateRuntimeCall();
        const newRegistry = new PortableRegistry(latest);

        expect(newRegistry.isRuntimeCallType(callTypeId)).toBe(true);
        expect(newRegistry.isRuntimeCallType(duplicated.id)).toBe(true);
        expect(newRegistry.getEnumOptions(duplicated.id)).toEqual({ tagKey: 'pallet', valueKey: 'palletCall' });
      });

      it('should encode & decode nested calls the same way as without the copy', () => {
        const { latest, callTypeId } = duplicateRuntimeCall();
        const $NewCall = new PortableRegistry(latest).findCodec<any>(callTypeId);
        const $Call = registry.findCodec<any>(callTypeId);

        const encoded = $NewCall.tryEncode(dispatchAs);
        expect(encoded).toEqual($Call.tryEncode(dispatchAs));
        expect($NewCall.tryDecode(encoded)).toEqual($Call.tryDecode(encoded));
        expect($NewCall.tryDecode(encoded).palletCall.params.call).toEqual(remark);
      });

      it('should not match an enum with the same path but different members', () => {
        const { latest, duplicated } = duplicateRuntimeCall();
        assert(duplicated.typeDef.type === 'Enum');
        duplicated.typeDef.value.members.pop();

        const newRegistry = new PortableRegistry(latest);
        expect(newRegistry.isRuntimeCallType(duplicated.id)).toBe(false);
        expect(newRegistry.getEnumOptions(duplicated.id)).toEqual({ tagKey: 'type', valueKey: 'value' });
      });

      it('should not match other types', () => {
        const { eventEnumTypeId } = metadata.latest.outerEnums;
        expect(registry.isRuntimeCallType(eventEnumTypeId)).toBe(false);
        expect(registry.isRuntimeCallType(1)).toBe(false);
        expect(registry.isRuntimeCallType(1_000_000)).toBe(false);
      });
    });
  });
});
