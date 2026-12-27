import { BlockHash, PortableRegistry, RuntimeApiMethodDefLatest, TypeRegistry } from '@dedot/codecs';
import { Metadata, toRuntimeApiMethods, toRuntimeApiSpecs } from '@dedot/runtime-specs';
import * as $ from '@dedot/shape';
import type { AnyShape } from '@dedot/shape';
import type {
  GenericRuntimeApiMethod,
  RuntimeApiMethodParamSpec,
  RuntimeApiMethodSpec,
  RuntimeApiName,
  RuntimeApiSpec,
} from '@dedot/types';
import {
  assert,
  calcRuntimeApiHash,
  isNumber,
  stringCamelCase,
  stringPascalCase,
  stringSnakeCase,
  u8aToHex,
  UnknownApiError,
} from '@dedot/utils';
import type { ISubstrateClient, ISubstrateClientAt, SubstrateRuntimeVersion } from '../types.js';
import { Executor, StateCallParams } from './Executor.js';
import { buildCompatibilityError, padArgsForOptionalParams } from './validation-helpers.js';

export const FallbackRuntimeApis: Record<string, number> = { '0x37e397fc7c91f5e4': 2 };

export const FallbackRuntimeApiSpecs = { Metadata };

/**
 * @name RuntimeApiExecutor
 * @description Execute a runtime api call,
 * runtime api definitions/specs are either from Metadata V15
 * or defined externally when initializing `Dedot` instance
 * via `ApiOptions.runtimeApis` option.
 */
export class RuntimeApiExecutor extends Executor {
  readonly #runtimeVersion?: SubstrateRuntimeVersion;

  constructor(
    client: ISubstrateClientAt<any> | ISubstrateClient<any, any>,
    atBlockHash?: BlockHash,
    runtimeVersion?: SubstrateRuntimeVersion,
  ) {
    super(client, atBlockHash);
    this.#runtimeVersion = runtimeVersion;
  }

  doExecute(runtimeApi: string, method: string): GenericRuntimeApiMethod {
    const runtimeApiName = stringPascalCase(runtimeApi);
    const methodName = stringSnakeCase(method);

    // Snapshot the registry once so typeIds from `metadata.apis` are always encoded/decoded
    // against that same registry even if a concurrent runtime upgrade swaps `client.registry`.
    const registry = this.#tryGetRegistry();

    const callName = this.#callName({ runtimeApiName, methodName });
    const callSpec = this.#findRuntimeApiMethodSpec(runtimeApiName, methodName, registry);

    assert(callSpec, new UnknownApiError(`Runtime api spec not found for ${callName}`));

    const callFn: GenericRuntimeApiMethod = async (...args: any[]) => {
      const { params } = callSpec;

      // Pad args with undefined for missing trailing optional parameters
      const withCodecs = params.every((p) => !!p.codec);
      const paddedArgs = padArgsForOptionalParams(
        args,
        params,
        withCodecs
          ? ({} as unknown as TypeRegistry) // intentional trick to pass-by client initialization
          : registry || this.registry,
      );

      const $ParamsTuple = $.Tuple(
        ...params.map((param) =>
          this.#findCodec(
            param, // --
            `Codec not found for param ${param.name}`,
            registry,
          ),
        ),
      );

      // Enhanced validation with detailed error messages
      try {
        $ParamsTuple.assert?.(paddedArgs);
      } catch (error: any) {
        // Enhance Shape assertion errors with detailed compatibility information
        if (error instanceof $.ShapeAssertError) {
          throw buildCompatibilityError(
            error, // --
            params,
            args,
            {
              apiName: `${runtimeApi}.${method}`,
              registry: registry || this.registry,
            },
          );
        }
        throw error;
      }

      const formattedInputs = $ParamsTuple.tryEncode(paddedArgs);
      const bytes = u8aToHex(formattedInputs);

      const callParams: StateCallParams = {
        func: callName,
        params: bytes,
        at: this.atBlockHash,
      };

      const result = await this.stateCall(callParams);

      return this.tryDecode(callSpec, result, registry);
    };

    callFn.meta = callSpec;

    return callFn;
  }

  tryDecode(callSpec: RuntimeApiMethodSpec, raw: any, registry?: PortableRegistry<any>) {
    const $codec = this.#findCodec(
      callSpec,
      `Codec not found to decode respond data for ${this.#callName(callSpec)}`,
      registry,
    );
    return $codec.tryDecode(raw);
  }

  tryEncode(paramSpec: RuntimeApiMethodParamSpec, value: any, registry?: PortableRegistry<any>): Uint8Array {
    const $codec = this.#findCodec(paramSpec, `Codec not found to encode input for param ${paramSpec.name}`, registry);
    return $codec.tryEncode(value);
  }

  #tryGetRegistry(): PortableRegistry<any> | undefined {
    try {
      return this.registry;
    } catch {
      return undefined;
    }
  }

  #findCodec(
    spec: { typeId?: number; type?: string; codec?: AnyShape },
    error?: string,
    registry?: PortableRegistry<any>,
  ): AnyShape {
    const { codec, typeId } = spec;

    if (codec) return codec;

    if (isNumber(typeId)) {
      return (registry || this.registry).findCodec(typeId);
    }

    throw new Error(error || 'Codec not found');
  }

  #callName({ runtimeApiName, methodName }: Pick<RuntimeApiMethodSpec, 'runtimeApiName' | 'methodName'>): string {
    return `${runtimeApiName}_${methodName}`;
  }

  #findRuntimeApiMethodSpec(
    runtimeApi: string,
    method: string,
    registry?: PortableRegistry<any>,
  ): RuntimeApiMethodSpec | undefined {
    const targetVersion = this.#findTargetRuntimeApiVersion(runtimeApi);

    if (!isNumber(targetVersion)) return undefined;

    const userDefinedSpec = this.#findDefinedSpec(this.client.options.runtimeApis, runtimeApi, method, targetVersion);
    if (userDefinedSpec) return userDefinedSpec;

    const methodDef = this.#findRuntimeApiMethodDef(runtimeApi, method, registry);
    if (methodDef) {
      return this.#toMethodSpec(runtimeApi, methodDef);
    }

    return this.#findDefinedSpec(FallbackRuntimeApiSpecs, runtimeApi, method, targetVersion);
  }

  #findRuntimeApiMethodDef(
    runtimeApi: string,
    method: string,
    registry?: PortableRegistry<any>,
  ): RuntimeApiMethodDefLatest | undefined {
    const metadata = registry?.metadata;
    if (!metadata) return undefined;

    for (const api of metadata.apis) {
      if (api.name !== runtimeApi) continue;

      for (const apiMethod of api.methods) {
        if (apiMethod.name === method) return apiMethod;
      }
    }
  }

  #toMethodSpec(runtimeApi: string, methodDef: RuntimeApiMethodDefLatest): RuntimeApiMethodSpec {
    const { name, inputs, output, docs } = methodDef;

    return {
      docs,
      runtimeApiName: runtimeApi,
      methodName: name,
      typeId: output,
      params: inputs.map(({ name, typeId }) => ({
        name,
        typeId,
      })),
    };
  }

  #findTargetRuntimeApiVersion(runtimeApi: string): number | undefined {
    const runtimeApiHash = calcRuntimeApiHash(runtimeApi);
    if (this.#runtimeVersion) {
      return this.#runtimeVersion.apis[runtimeApiHash] || FallbackRuntimeApis[runtimeApiHash];
    }

    try {
      return this.client.runtimeVersion.apis[runtimeApiHash] || FallbackRuntimeApis[runtimeApiHash];
    } catch {
      return FallbackRuntimeApis[runtimeApiHash];
    }
  }

  #findDefinedSpec(
    specs: Record<RuntimeApiName, RuntimeApiSpec[]> | undefined,
    runtimeApi: string,
    method: string,
    runtimeApiVersion: number,
  ): RuntimeApiMethodSpec | undefined {
    if (!specs) return undefined;

    const methodSpecs = toRuntimeApiSpecs(specs).map(toRuntimeApiMethods).flat();

    return methodSpecs.find(
      ({ runtimeApiName, methodName, version }) =>
        `${stringPascalCase(runtimeApiName!)}_${stringSnakeCase(methodName)}` === `${runtimeApi}_${method}` &&
        runtimeApiVersion === version,
    );
  }
}
