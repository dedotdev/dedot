import { $Metadata, RuntimeVersion, unwrapOpaqueMetadata } from '@dedot/codecs';
import staticSubstrateV15 from '@dedot/codecs/metadata/__tests__/substrate-v15-hex.js';
import { ApiCompatibilityError, assert, calcRuntimeApiHash, HexString, u8aToHex } from '@dedot/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LegacyClient } from '../LegacyClient.js';
import MockProvider, { MockedRuntimeVersion } from './MockProvider.js';

const originalMetadata = unwrapOpaqueMetadata(staticSubstrateV15);

/**
 * Since polkadot-sdk stable2612, `Box<CachedCall<RuntimeCall>>` call params point to
 * a second copy of `RuntimeCall` which has its own type id in the metadata.
 */
const metadataWithDuplicatedRuntimeCall = (): HexString => {
  const metadata = $Metadata.tryDecode(originalMetadata);
  assert(metadata.metadataVersioned.type === 'V15');

  const { types, extrinsic, pallets } = metadata.metadataVersioned.value;
  const duplicatedId = types.length;
  types.push({ ...structuredClone(types[extrinsic.callTypeId]), id: duplicatedId });

  const utilityCalls = types[pallets.find((p) => p.name === 'Utility')!.calls!].typeDef;
  assert(utilityCalls.type === 'Enum');
  const callField = utilityCalls.value.members
    .find((m) => m.name === 'dispatch_as')!
    .fields.find((f) => f.name === 'call')!;
  expect(callField.typeId).toEqual(extrinsic.callTypeId);
  callField.typeId = duplicatedId;

  return u8aToHex($Metadata.tryEncode(metadata));
};

const runtimeVersion = {
  ...MockedRuntimeVersion,
  apis: [...MockedRuntimeVersion.apis, [calcRuntimeApiHash('TransactionPaymentCallApi'), 3]] as RuntimeVersion['apis'],
};

describe.each([
  { name: 'one RuntimeCall type', metadata: () => originalMetadata },
  { name: 'duplicated RuntimeCall types', metadata: metadataWithDuplicatedRuntimeCall },
])('Nested calls with $name', ({ metadata }) => {
  const asOrigin = { type: 'System', value: { type: 'Root' } } as const;
  const dispatchAsRemarkHex = '0x0103000000000400';

  let client: LegacyClient;
  let provider: MockProvider;

  beforeEach(async () => {
    provider = new MockProvider(runtimeVersion, metadata());
    client = await LegacyClient.new({ provider });
  });

  afterEach(async () => {
    await client.disconnect();
    vi.restoreAllMocks();
  });

  it('should accept the call of another tx', () => {
    const remark = client.tx.system.remark('0x00');

    expect(client.tx.utility.dispatchAs(asOrigin, remark.call).callHex).toEqual(dispatchAsRemarkHex);
  });

  it('should decode nested calls to { pallet, palletCall }', () => {
    const { call } = client.toTx(dispatchAsRemarkHex);

    expect(call).toEqual({
      pallet: 'Utility',
      palletCall: {
        name: 'DispatchAs',
        params: {
          asOrigin,
          call: { pallet: 'System', palletCall: { name: 'Remark', params: { remark: '0x00' } } },
        },
      },
    });
  });

  it('should accept nested calls in runtime apis', async () => {
    const providerSend = vi.spyOn(provider, 'send').mockResolvedValue('0x');
    const { call } = client.tx.utility.dispatchAs(asOrigin, client.tx.system.remark('0x00').call);

    // The mocked response is not decodable, we only care about the encoded params
    await client.call.transactionPaymentCallApi.queryCallInfo(call, 8).catch(() => {});

    expect(providerSend).toHaveBeenCalledWith('state_call', [
      'TransactionPaymentCallApi_query_call_info',
      `${dispatchAsRemarkHex}08000000`,
    ]);
  });

  it('should reject nested calls in { type, value } shape', () => {
    const { pallet, palletCall } = client.tx.system.remark('0x00').call;

    expect(() => client.tx.utility.dispatchAs(asOrigin, { type: pallet, value: palletCall } as any).callHex).toThrow(
      ApiCompatibilityError,
    );
  });
});
