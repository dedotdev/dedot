import { EnumOptions, Tuple } from '@dedot/shape';
import { assert, blake2_256, HashFn, HexString, hexToU8a, isObject, isU8a, u8aToHex } from '@dedot/utils';
import type { DispatchError, ModuleError } from '../codecs/known/index.js';
import { $Extrinsic } from '../extrinsic/index.js';
import type { MetadataLatest, PalletErrorMetadataLatest, PortableType, TypeId } from '../metadata/index.js';
import { GenericChainKnownTypes } from '../types/index.js';
import { TypeRegistry } from './TypeRegistry.js';

/**
 * Codec registry for portable types from metadata
 */
export class PortableRegistry<KnownTypes extends GenericChainKnownTypes = GenericChainKnownTypes> extends TypeRegistry {
  readonly #metadata: MetadataLatest;
  #hasher: HashFn;

  constructor(metadata: MetadataLatest, hasher?: HashFn) {
    super(metadata.types);
    this.#metadata = metadata;
    this.#hasher = hasher || blake2_256;
  }

  get $Extrinsic() {
    return $Extrinsic<KnownTypes>(this);
  }

  // default to version 0 for now
  $Extra(extensionVersion: number = 0) {
    const { signedExtensions, signedExtensionsByVersion } = this.metadata.extrinsic;

    const signedExtensionIndexes = signedExtensionsByVersion.get(extensionVersion);

    assert(signedExtensionIndexes, `No signed extensions found for extension version ${extensionVersion}`);

    const signedExtensionsVersioned = signedExtensionIndexes.map((index) => signedExtensions[index]);
    const extraCodecs = signedExtensionsVersioned.map(({ typeId }) => this.findCodec(typeId));

    return Tuple(...extraCodecs);
  }

  get metadata(): MetadataLatest {
    return this.#metadata;
  }

  hash(input: Uint8Array): Uint8Array {
    return this.#hasher(input);
  }

  hashAsHex(input: Uint8Array | HexString): HexString {
    if (isU8a(input)) {
      return u8aToHex(this.hash(input));
    } else {
      return u8aToHex(this.hash(hexToU8a(input)));
    }
  }

  setHasher(hasher: HashFn) {
    this.#hasher = hasher;
  }

  findErrorMeta(errorInfo: ModuleError | DispatchError): PalletErrorMetadataLatest | undefined {
    const moduleError =
      isObject<DispatchError>(errorInfo) && errorInfo.type === 'Module' ? errorInfo.value : (errorInfo as ModuleError);

    const targetPallet = this.metadata!.pallets.find((p) => p.index === moduleError.index);
    if (!targetPallet || !targetPallet.error) return;

    const def = this.metadata!.types[targetPallet.error.typeId];
    if (!def) return;

    const { type, value } = def.typeDef;
    if (type !== 'Enum') return;

    const errorDef = value.members.find(({ index }) => index === hexToU8a(moduleError.error)[0]);
    if (!errorDef) return;

    return {
      ...errorDef,
      fieldCodecs: errorDef.fields.map(({ typeId }) => this.findCodec(typeId)),
      pallet: targetPallet.name,
      palletIndex: targetPallet.index,
    };
  }

  findType(typeId: TypeId): PortableType {
    const type = this.types[typeId];
    if (!type) {
      throw new Error(`Cannot find portable type for id: ${typeId}`);
    }

    return type;
  }

  /**
   * Custom enum labels for different types
   *
   * @param typeId
   */
  override getEnumOptions(typeId: TypeId): EnumOptions {
    const {
      extrinsic: { callTypeId },
      outerEnums: { eventEnumTypeId, errorEnumTypeId },
    } = this.metadata;

    if (typeId === eventEnumTypeId) {
      return {
        tagKey: 'pallet',
        valueKey: 'palletEvent',
      };
    } else if (this.isRuntimeCallType(typeId)) {
      return {
        tagKey: 'pallet',
        valueKey: 'palletCall',
      };
    } else if (typeId === errorEnumTypeId) {
      return {
        tagKey: 'pallet',
        valueKey: 'palletError',
      };
    } else if (
      this.getFieldTypeIdsFromEnum(eventEnumTypeId).includes(typeId) ||
      this.getFieldTypeIdsFromEnum(errorEnumTypeId).includes(typeId)
    ) {
      return {
        tagKey: 'name',
        valueKey: 'data',
      };
    } else if (this.getFieldTypeIdsFromEnum(callTypeId).includes(typeId)) {
      return {
        tagKey: 'name',
        valueKey: 'params',
      };
    }

    return {
      tagKey: 'type',
      valueKey: 'value',
    };
  }

  /**
   * Check if a type is the outer `RuntimeCall` enum of the runtime
   *
   * We use custom labels for calls (`{ pallet, palletCall }` instead of `{ type, value }`),
   * so we have to know which types are calls. Comparing with `callTypeId` alone is not enough,
   * the metadata can list `RuntimeCall` more than once under different type ids.
   *
   * E.g: since polkadot-sdk stable2612, nested call params are `Box<CachedCall<RuntimeCall>>`.
   * `CachedCall` describes itself as a `RuntimeCall` but gets its own type id,
   * so on Kusama 2.8.0 `RuntimeCall` is both type 8 (`callTypeId`) & type 140 (`dispatch_as`, `proxy`, ...).
   *
   * A copy is generated from the same Rust type, so it has the same path & the same members.
   * We check both since the path alone is not unique, different types can share the same path
   * (e.g: Kusama Asset Hub has 3 different `pallet_assets::pallet::Call` types, one per pallet instance).
   *
   * If a type is not matched here, it's treated as a plain enum & keeps the `{ type, value }` labels.
   *
   * @param typeId
   */
  isRuntimeCallType(typeId: TypeId): boolean {
    const { callTypeId } = this.metadata.extrinsic;
    if (typeId === callTypeId) return true;

    // Not using `findType` here since it throws on unknown type ids
    const type = this.types[typeId];
    const callType = this.types[callTypeId];
    if (!type || !callType) return false;

    // Types like tuples or primitives have an empty path, an empty path should never be a match
    if (callType.path.length === 0) return false;
    if (type.path.join('::') !== callType.path.join('::')) return false;

    if (type.typeDef.type !== 'Enum' || callType.typeDef.type !== 'Enum') return false;

    // One member per pallet, e.g: { name: 'System', index: 0, fields: [{ typeId: <frame_system Call> }] }
    const members = type.typeDef.value.members;
    const callMembers = callType.typeDef.value.members;

    return (
      members.length === callMembers.length &&
      members.every(({ name, index, fields }, i) => {
        const callMember = callMembers[i];

        return (
          name === callMember.name && // pallet name
          index === callMember.index && // pallet index, the first byte of an encoded call
          // Only the outer enum is duplicated, both copies point to the same pallet call types.
          // So comparing type ids is enough, no need to compare the nested types recursively
          fields.length === callMember.fields.length &&
          fields.every((field, j) => field.typeId === callMember.fields[j].typeId)
        );
      })
    );
  }

  getFieldTypeIdsFromEnum(typeId: TypeId): number[] {
    try {
      const eventType = this.findType(typeId);

      if (eventType.typeDef.type === 'Enum') {
        return eventType.typeDef.value.members.map((m) => m.fields[0].typeId);
      }
    } catch {
      // In-case of metadata v14, we don't have an explicit type for RuntimeError
      // For now, we just ignore the error and return an empty array
    }

    return [];
  }
}
