import { $Metadata, unwrapOpaqueMetadata } from '@dedot/codecs';
import staticSubstrateV15 from '@dedot/codecs/metadata/__tests__/substrate-v15-hex.js';
import { describe, expect, it } from 'vitest';
import { TypesGen } from '../TypesGen.js';

describe('TypesGen', () => {
  // Since polkadot-sdk stable2612, `Box<CachedCall<RuntimeCall>>` call params point to
  // a second copy of `RuntimeCall` which has its own type id in the metadata
  it('should generate the same types for a duplicated RuntimeCall', () => {
    const latest = $Metadata.tryDecode(unwrapOpaqueMetadata(staticSubstrateV15)).latest;
    const { callTypeId } = latest.extrinsic;
    const duplicatedId = latest.types.length;
    latest.types.push({ ...structuredClone(latest.types[callTypeId]), id: duplicatedId });

    const typesGen = new TypesGen(latest);

    expect(typesGen.generateType(callTypeId, 1)).toEqual('KitchensinkRuntimeRuntimeCallLike');
    expect(typesGen.generateType(duplicatedId, 1)).toEqual('KitchensinkRuntimeRuntimeCallLike');
    expect(typesGen.generateType(duplicatedId, 1, true)).toEqual('KitchensinkRuntimeRuntimeCall');
    expect(typesGen.includedTypes[duplicatedId].skip).toBe(true);
  });
});
