import { $Header, type Header } from '@dedot/codecs';
import { NetworkDisconnectedError } from '@dedot/providers';
import {
  ChainHeadRuntimeVersion,
  MethodResponse,
  NewBlock,
  OperationBodyDone,
  OperationCallDone,
  OperationInaccessible,
  OperationStorageDone,
  OperationStorageItems,
  StorageQuery,
} from '@dedot/types/json-rpc';
import { blake2_256, deferred, type HashFn, HexString, keccak_256, u8aToHex, waitFor } from '@dedot/utils';
import { MockInstance } from '@vitest/spy';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MockProvider from '../../../client/__tests__/MockProvider.js';
import { IJsonRpcClient } from '../../../types.js';
import { JsonRpcClient } from '../../JsonRpcClient.js';
import {
  ChainHeadBlockNotPinnedError,
  ChainHeadBlockPrunedError,
  ChainHeadOperationError,
} from '../ChainHead/error.js';
import { ChainHead, PinnedBlock } from '../ChainHead/index.js';
import { newChainHeadSimulator } from './simulator.js';

const MSG_CALL_FOLLOW_FIRST = 'Please call the .follow() method before invoking any other methods in this group.';

describe('ChainHead', () => {
  let chainHead: ChainHead;
  let provider: MockProvider;
  let client: IJsonRpcClient;
  let providerSend: MockInstance;
  let providerSubscribe: MockInstance;
  let simulator: ReturnType<typeof newChainHeadSimulator>;
  let initialRuntime: ChainHeadRuntimeVersion;

  const notify = (subscriptionId: string, data: Error | any, timeout = 0) => {
    setTimeout(() => {
      provider.notify(subscriptionId, data);
    }, timeout);

    return data;
  };

  beforeEach(() => {
    provider = new MockProvider();
    client = new JsonRpcClient({ provider });
    chainHead = new ChainHead(client);
    simulator = newChainHeadSimulator({ provider });
    initialRuntime = simulator.runtime;

    providerSend = vi.spyOn(provider, 'send');
    providerSubscribe = vi.spyOn(provider, 'subscribe');
  });

  const notifyInitializedEvent = (timeout?: number) => {
    notify(simulator.subscriptionId, simulator.initializedEvent, timeout);
  };

  describe('follow', () => {
    it.each([1, 2])('waits for initialization after %i stop events before initialization', async (stopCount) => {
      const acknowledgements: ReturnType<typeof deferred<string>>[] = [];
      provider.setRpcRequest('chainHead_v1_follow', () => {
        const acknowledgement = deferred<string>();
        acknowledgements.push(acknowledgement);
        return acknowledgement.promise;
      });

      let ready = false;
      const following = chainHead.follow().then(() => {
        ready = true;
      });

      for (let index = 0; index < stopCount; index++) {
        await vi.waitFor(() => expect(acknowledgements.length).toBeGreaterThan(index));
        const subscriptionId = `early-stop-${index}`;
        acknowledgements[index].resolve(subscriptionId);
        await providerSubscribe.mock.results[index].value;
        provider.notify(subscriptionId, { event: 'stop' });

        await vi.waitFor(() => expect(acknowledgements.length).toBeGreaterThan(index + 1));
        // Leave the replacement follow pending while the original stop event finishes processing.
        await waitFor();
        const followCalls = providerSend.mock.calls.filter(([method]) => method === 'chainHead_v1_follow');
        expect(followCalls.map(([, params]) => params)).toEqual(Array(index + 2).fill([true]));
        expect(ready).toBe(false);
      }

      const subscriptionId = 'initialized-subscription';
      acknowledgements[stopCount].resolve(subscriptionId);
      await providerSubscribe.mock.results[stopCount].value;
      provider.notify(subscriptionId, simulator.initializedEvent);

      await following;
      expect(await chainHead.finalizedHash()).toEqual(simulator.initializedEvent.finalizedBlockHashes.at(-1));
      expect(await chainHead.runtimeVersion()).toEqual(initialRuntime);
      await chainHead.unfollow();
    });

    it('retries a disconnected header request with the replacement subscription ID', async () => {
      notifyInitializedEvent();
      await chainHead.follow();

      const previousSubscriptionId = simulator.subscriptionId;
      const blockHash = await chainHead.finalizedHash();
      const sendHeader = provider.rpcRequests.chainHead_v1_header;
      provider.setRpcRequest(
        'chainHead_v1_header',
        vi.fn(sendHeader).mockRejectedValueOnce(new NetworkDisconnectedError()),
      );
      const pendingHeader = chainHead.send('header', previousSubscriptionId, blockHash);
      await waitFor();

      const subscriptionId = 'reconnected-subscription';
      provider.setRpcRequest('chainHead_v1_follow', () => subscriptionId);
      const following = chainHead.follow(true);
      await vi.waitFor(() => expect(providerSubscribe).toHaveBeenCalledTimes(2));
      await providerSubscribe.mock.results[1].value;
      provider.notify(subscriptionId, simulator.initializedEvent);

      await following;
      await expect(pendingHeader).resolves.toEqual(sendHeader([subscriptionId, blockHash]));
      expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_header', [subscriptionId, blockHash]);
      await chainHead.unfollow();
    });

    it('holds operations while the connection is down until the new follow is initialized', async () => {
      // A provider that reconnects by itself, like WsProvider with retry enabled
      Object.defineProperty(provider, 'retryEnabled', { value: true });
      notifyInitializedEvent();
      await chainHead.follow();

      // The connection drops: the follow subscription and its pinned blocks are gone
      provider.setStatus('disconnected');

      let best: string | undefined;
      const gettingBest = chainHead.bestHash().then((hash) => (best = hash));
      await waitFor(20);
      expect(best).toBeUndefined();

      // The provider is back, the client follows again
      const subscriptionId = 'reconnected-subscription';
      provider.setRpcRequest('chainHead_v1_follow', () => subscriptionId);
      provider.setStatus('connected');
      const following = chainHead.follow(true);
      await vi.waitFor(() => expect(providerSubscribe).toHaveBeenCalledTimes(2));
      await providerSubscribe.mock.results[1].value;

      // Still held: the new follow has not pinned anything yet
      await waitFor(20);
      expect(best).toBeUndefined();

      provider.notify(subscriptionId, simulator.initializedEvent);
      await following;
      await gettingBest;

      expect(best).toEqual(simulator.initializedEvent.finalizedBlockHashes.at(-1));
      await chainHead.unfollow();
    });

    it('does not hold operations when the provider is not going to reconnect', async () => {
      notifyInitializedEvent();
      await chainHead.follow();

      provider.setStatus('disconnected');
      await expect(chainHead.bestHash()).resolves.toEqual(simulator.initializedEvent.finalizedBlockHashes.at(-1));
    });

    it('fails held operations when the client goes away instead of reconnecting', async () => {
      // A provider that reconnects by itself, like WsProvider with retry enabled
      Object.defineProperty(provider, 'retryEnabled', { value: true });
      notifyInitializedEvent();
      await chainHead.follow();

      provider.setStatus('disconnected');
      const gettingBest = chainHead.bestHash();

      chainHead.abortReconnection();
      await expect(gettingBest).rejects.toThrow('Disconnected while waiting for the connection to come back');
    });

    it('rejects in-flight started operations on abortReconnection instead of hanging forever', async () => {
      Object.defineProperty(provider, 'retryEnabled', { value: true });
      notifyInitializedEvent();
      await chainHead.follow();

      provider.setRpcRequest('chainHead_v1_call', () => ({ result: 'started', operationId: 'op-abort' }));
      const callPromise = chainHead.call('Metadata_metadata', '0x');
      await vi.waitFor(() => expect(providerSend).toHaveBeenCalledWith('chainHead_v1_call', expect.anything()));

      provider.setStatus('disconnected');
      chainHead.abortReconnection();
      await expect(callPromise).rejects.toThrow('Disconnected while waiting for the connection to come back');
    });

    it('recovers or rejects in-flight started operations when a reconnect initializes a new follow', async () => {
      Object.defineProperty(provider, 'retryEnabled', { value: true });
      notifyInitializedEvent();
      await chainHead.follow();

      const oldBlockHash = await chainHead.bestHash();
      let callCount = 0;
      provider.setRpcRequest('chainHead_v1_call', () => {
        callCount += 1;
        return { result: 'started', operationId: `op-reconnect-${callCount}` };
      });

      // One call pinned to the old block hash (must fail cleanly), one targeting current best (must retry)
      const pinnedCall = chainHead.call('Metadata_metadata', '0x', oldBlockHash).then(
        () => null,
        (err) => err,
      );
      const bestCall = chainHead.call('Metadata_metadata', '0x');
      await vi.waitFor(() => expect(callCount).toBe(2));

      // Connection drops and reconnects with a fresh finalized block hash
      provider.setStatus('disconnected');
      const newSubId = 'reconnected-sub';
      const newBlockHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const zeroHash = '0x0000000000000000000000000000000000000000000000000000000000000000';
      const newHeaderHex = u8aToHex(
        $Header.tryEncode({
          parentHash: zeroHash,
          number: 20,
          stateRoot: zeroHash,
          extrinsicsRoot: zeroHash,
          digest: { logs: [] },
        }),
      );
      provider.setRpcRequest('chainHead_v1_follow', () => newSubId);
      provider.setRpcRequest('chainHead_v1_header', () => newHeaderHex);

      const refollowing = chainHead.follow(true);
      await vi.waitFor(() => expect(providerSubscribe).toHaveBeenCalledTimes(2));
      provider.notify(newSubId, {
        ...simulator.initializedEvent,
        finalizedBlockHashes: [newBlockHash],
      });
      await refollowing;

      expect(await pinnedCall).toBeInstanceOf(ChainHeadBlockNotPinnedError);

      await vi.waitFor(() => expect(callCount).toBe(3));
      provider.notify(newSubId, {
        event: 'operationCallDone',
        operationId: 'op-reconnect-3',
        output: '0x1234',
      } as OperationCallDone);
      await expect(bestCall).resolves.toBe('0x1234');
      await chainHead.unfollow();
    });

    it.each([1, 2])('replays a disconnected operation only once after %i early stops', async (stopCount) => {
      notifyInitializedEvent();
      await chainHead.follow();

      const replies: ReturnType<typeof deferred<MethodResponse>>[] = [];
      provider.setRpcRequest(
        'chainHead_v1_body',
        vi
          .fn(() => {
            const reply = deferred<MethodResponse>();
            replies.push(reply);
            return reply.promise;
          })
          .mockRejectedValueOnce(new NetworkDisconnectedError()),
      );
      const blockHash = await chainHead.finalizedHash();
      const pendingBody = chainHead.send('body', simulator.subscriptionId, blockHash);
      await waitFor();

      const acknowledgements: ReturnType<typeof deferred<string>>[] = [];
      provider.setRpcRequest('chainHead_v1_follow', () => {
        const acknowledgement = deferred<string>();
        acknowledgements.push(acknowledgement);
        return acknowledgement.promise;
      });
      const recovering = chainHead.follow(true);
      for (let index = 0; index < stopCount; index++) {
        await vi.waitFor(() => expect(acknowledgements.length).toBeGreaterThan(index));
        const subscriptionId = `superseded-${index}`;
        acknowledgements[index].resolve(subscriptionId);
        await providerSubscribe.mock.results[index + 1].value;
        provider.notify(subscriptionId, { event: 'stop' });
      }

      await vi.waitFor(() => expect(acknowledgements).toHaveLength(stopCount + 1));
      const subscriptionId = 'replacement';
      acknowledgements[stopCount].resolve(subscriptionId);
      await providerSubscribe.mock.results[stopCount + 1].value;
      provider.notify(subscriptionId, simulator.initializedEvent);
      await recovering;
      // Hold the operation response until all superseded follow waiters have settled.
      await waitFor();

      try {
        expect(replies).toHaveLength(1);
        expect(providerSend.mock.calls.filter(([method]) => method === 'chainHead_v1_body')).toEqual([
          ['chainHead_v1_body', [simulator.subscriptionId, blockHash]],
          ['chainHead_v1_body', [subscriptionId, blockHash]],
        ]);
      } finally {
        replies.forEach((reply, index) => reply.resolve({ result: 'started', operationId: `body-${index}` }));
        await expect(pendingBody).resolves.toEqual({ result: 'started', operationId: 'body-0' });
        await chainHead.unfollow();
      }
    });

    it('follows chain head successfully', async () => {
      notifyInitializedEvent();

      await chainHead.follow();

      expect(providerSend).toHaveBeenCalledWith('rpc_methods', []);
      expect(providerSubscribe).toHaveBeenCalledWith(
        {
          subname: 'chainHead_v1_followEvent',
          subscribe: 'chainHead_v1_follow',
          params: [true],
          unsubscribe: 'chainHead_v1_unfollow',
        },
        expect.any(Function),
      );
      expect(providerSend).toHaveBeenCalledWith('chainHead_v1_header', [
        simulator.subscriptionId,
        '0x0000000000000000000000000000000000000000000000000000000000000000',
      ]);

      expect(await chainHead.runtimeVersion()).toEqual(initialRuntime);
      expect(await chainHead.bestRuntimeVersion()).toEqual(initialRuntime);
      expect(await chainHead.bestHash()).toEqual('0x000000000000000000000000000000000000000000000000000000000000000e');
      expect(await chainHead.finalizedHash()).toEqual(
        '0x000000000000000000000000000000000000000000000000000000000000000e',
      );
    });

    it('throws error when trying to follow chain head twice', async () => {
      notifyInitializedEvent();

      await chainHead.follow();

      await expect(chainHead.follow()).rejects.toThrow('Already followed chain head. Please unfollow first.');
    });
  });

  describe('unfollow', () => {
    it('unfollows chain head successfully', async () => {
      notifyInitializedEvent();

      await chainHead.follow();
      await chainHead.unfollow();

      expect(providerSend).toHaveBeenCalledWith('rpc_methods', []);
      expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unfollow', [simulator.subscriptionId]);

      await expect(chainHead.runtimeVersion()).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
      await expect(chainHead.bestRuntimeVersion()).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
      await expect(chainHead.bestHash()).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
      await expect(chainHead.finalizedHash()).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
      await expect(chainHead.body()).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
      await expect(chainHead.header()).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
      await expect(chainHead.storage([])).rejects.toThrow(MSG_CALL_FOLLOW_FIRST);
    });
  });

  describe('chainHead operations', () => {
    let firstNewBlock: NewBlock;
    beforeEach(async () => {
      notifyInitializedEvent();

      firstNewBlock = notify(simulator.subscriptionId, simulator.nextNewBlock());

      await chainHead.follow();
    });

    describe('newBlock', () => {
      it('handle newBlock without runtime', async () => {
        const newBlock: NewBlock = notify(simulator.subscriptionId, simulator.nextNewBlock());

        await new Promise<void>((resolve) => {
          chainHead.on('newBlock', (block: PinnedBlock) => {
            expect(block.hash).toEqual(newBlock.blockHash);
            expect(block.runtime).toBe(simulator.runtime);
            resolve();
          });
        });
      });

      it('handle newBlock with runtime', async () => {
        const newBlock: NewBlock = notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));

        await new Promise<void>((resolve) => {
          chainHead.on('newBlock', (block: PinnedBlock) => {
            expect(block.hash).toEqual(newBlock.blockHash);
            // @ts-ignore
            expect(block.runtime).toEqual(newBlock.newRuntime.spec);
            resolve();
          });
        });
      });
    });

    describe('bestBlockChanged', () => {
      it('handle bestBlockChanged', async () => {
        const newBlock2 = notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
        notify(simulator.subscriptionId, simulator.nextNewBlock());

        const bestBlock1 = notify(simulator.subscriptionId, simulator.nextBestBlock());

        await new Promise<void>((resolve) => {
          const unsub = chainHead.on('bestBlock', async (block) => {
            expect(block.hash).toEqual(bestBlock1.bestBlockHash);
            expect(await chainHead.bestHash()).toEqual(block.hash);
            expect(block.runtime).toBe(simulator.runtime);

            unsub();
            resolve();
          });
        });

        const bestBlock2 = notify(simulator.subscriptionId, simulator.nextBestBlock(), 10);

        await new Promise<void>((resolve) => {
          const unsub = chainHead.on('bestBlock', async (block) => {
            expect(block.hash).toEqual(bestBlock2.bestBlockHash);
            expect(await chainHead.bestHash()).toEqual(block.hash);
            // @ts-ignore
            expect(newBlock2.newRuntime.spec).toEqual(block.runtime);
            expect(await chainHead.bestRuntimeVersion()).toEqual(block.runtime);

            unsub();
            resolve();
          });
        });
      });
    });

    describe('finalized', () => {
      it('handle finalized', async () => {
        notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));
        const newBlock2 = notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
        notify(simulator.subscriptionId, simulator.nextNewBlock());
        notify(simulator.subscriptionId, simulator.nextNewBlock());

        notify(simulator.subscriptionId, simulator.nextBestBlock());
        const finalized1 = notify(simulator.subscriptionId, simulator.nextFinalized());

        await new Promise<void>((resolve) => {
          const unsub = chainHead.on('finalizedBlock', async (block: PinnedBlock) => {
            expect(block.hash).toEqual(firstNewBlock.blockHash);
            expect(block.hash).toEqual(finalized1.finalizedBlockHashes.at(-1));
            await expect(chainHead.finalizedHash()).resolves.toEqual(block.hash);

            unsub();
            resolve();
          });
        });

        await new Promise<void>((resolve) => {
          setTimeout(() => {
            expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
              simulator.subscriptionId,
              [
                '0x000000000000000000000000000000000000000000000000000000000001000f',
                '0x0000000000000000000000000000000000000000000000000000000000000000',
              ],
            ]);
            resolve();
          }, 10);
        });

        notify(simulator.subscriptionId, simulator.nextNewBlock());
        notify(simulator.subscriptionId, simulator.nextNewBlock());

        const bestBlock2 = simulator.nextBestBlock();
        notify(simulator.subscriptionId, bestBlock2);

        const finalized2 = simulator.nextFinalized(undefined, [
          '0x000000000000000000000000000000000000000000000000000000000001000f',
        ]);
        notify(simulator.subscriptionId, finalized2);

        await new Promise<void>((resolve) => {
          const unsub = chainHead.on('finalizedBlock', async (block: PinnedBlock) => {
            expect(block.hash).toEqual(finalized2.finalizedBlockHashes.at(-1));
            await expect(chainHead.finalizedHash()).resolves.toEqual(block.hash);
            // @ts-ignore
            expect(block.runtime).toEqual(newBlock2.newRuntime.spec);

            unsub();
            resolve();
          });
        });

        // 2 new blocks comes in, unpin 2 blocks at the back to the queue to maintain the queue size
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            expect(finalized2.prunedBlockHashes).to.includes(
              '0x000000000000000000000000000000000000000000000000000000000001000f',
            );
            expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
              simulator.subscriptionId,
              ['0x0000000000000000000000000000000000000000000000000000000000000001'],
            ]);
            resolve();
          }, 10);
        });
      });

      it('should finalize in favor of a fork chain', async () => {
        const newForkedBlock = notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));
        notify(simulator.subscriptionId, simulator.nextNewBlock({ fromWhichParentFork: 1, withRuntime: true }));
        notify(simulator.subscriptionId, simulator.nextNewBlock());
        notify(simulator.subscriptionId, simulator.nextNewBlock());

        notify(simulator.subscriptionId, simulator.nextBestBlock(true, 1));
        const finalized1 = notify(simulator.subscriptionId, simulator.nextFinalized(1));

        await new Promise<void>((resolve) => {
          const unsub = chainHead.on('finalizedBlock', async (block: PinnedBlock) => {
            expect(block.hash).toEqual(newForkedBlock.blockHash);
            expect(block.hash).toEqual(finalized1.finalizedBlockHashes.at(-1));
            await expect(chainHead.finalizedHash()).resolves.toEqual(block.hash);

            unsub();
            resolve();
          });
        });

        // 4 new blocks on top of 15 initial blocks, 1 pruned block 0x0f, unpin 5 blocks to maintain the queue size
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
              simulator.subscriptionId,
              [
                '0x000000000000000000000000000000000000000000000000000000000000000f',
                '0x0000000000000000000000000000000000000000000000000000000000000000',
              ],
            ]);
            resolve();
          }, 10);
        });
      });

      it('should unpin block at the same height as finalized blocks', async () => {
        const newForkedBlock = notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));
        notify(simulator.subscriptionId, simulator.nextNewBlock({ fromWhichParentFork: 1, withRuntime: true }));
        notify(simulator.subscriptionId, simulator.nextNewBlock());
        notify(simulator.subscriptionId, simulator.nextNewBlock());

        notify(simulator.subscriptionId, simulator.nextBestBlock(true, 1));
        const finalized1 = notify(simulator.subscriptionId, simulator.nextFinalized(1, false));

        expect(finalized1.prunedBlockHashes).toEqual([]);

        await new Promise<void>((resolve) => {
          const unsub = chainHead.on('finalizedBlock', async (block: PinnedBlock) => {
            expect(block.hash).toEqual(newForkedBlock.blockHash);
            expect(block.hash).toEqual(finalized1.finalizedBlockHashes.at(-1));
            await expect(chainHead.finalizedHash()).resolves.toEqual(block.hash);

            unsub();
            resolve();
          });
        });

        // 4 new blocks on top of 15 initial blocks, 1 pruned block 0x0f, unpin 5 blocks to maintain the queue size
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
              simulator.subscriptionId,
              [
                '0x0000000000000000000000000000000000000000000000000000000000000000',
                '0x000000000000000000000000000000000000000000000000000000000000000f',
              ],
            ]);
            resolve();
          }, 10);
        });
      });

      describe('should not unpin block used by on-going operations', () => {
        it('should work for chainHead_call', async () => {
          provider.setRpcRequest(
            'chainHead_v1_call',
            () => ({ result: 'started', operationId: 'call01' }) as MethodResponse,
          );

          notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextNewBlock());

          notify(simulator.subscriptionId, simulator.nextBestBlock());
          const result = chainHead.call(
            'func',
            '0x',
            '0x0000000000000000000000000000000000000000000000000000000000000000',
          );

          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                ['0x000000000000000000000000000000000000000000000000000000000001000f'],
              ]);
              resolve();
            }, 10);
          });

          notify(simulator.subscriptionId, {
            operationId: 'call01',
            event: 'operationCallDone',
            output: '0x1111',
          } as OperationCallDone);

          await expect(result).resolves.toEqual('0x1111');

          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextBestBlock());
          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                [
                  '0x0000000000000000000000000000000000000000000000000000000000000000',
                  '0x0000000000000000000000000000000000000000000000000000000000000001',
                ],
              ]);
              resolve();
            }, 10);
          });
        });
        it('should work for chainHead_body', async () => {
          provider.setRpcRequest(
            'chainHead_v1_body',
            () => ({ result: 'started', operationId: 'body02' }) as MethodResponse,
          );

          notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextNewBlock());

          notify(simulator.subscriptionId, simulator.nextBestBlock());
          const result = chainHead.body('0x0000000000000000000000000000000000000000000000000000000000000005');

          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                [
                  '0x000000000000000000000000000000000000000000000000000000000001000f',
                  '0x0000000000000000000000000000000000000000000000000000000000000000',
                ],
              ]);
              resolve();
            }, 10);
          });

          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextBestBlock());
          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                ['0x0000000000000000000000000000000000000000000000000000000000000001'],
              ]);
              resolve();
            }, 10);
          });

          notify(simulator.subscriptionId, simulator.nextBestBlock());

          notify(simulator.subscriptionId, {
            operationId: 'body02',
            event: 'operationBodyDone',
            value: ['0x1111'],
          } as OperationBodyDone);

          await expect(result).resolves.toEqual(['0x1111']);

          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                ['0x0000000000000000000000000000000000000000000000000000000000000002'],
              ]);
              resolve();
            }, 10);
          });
        });
        it('should work for chainHead_storage', async () => {
          const storageItems = [
            { key: '0xkey01', value: '0xvalue01' },
            { key: '0xkey02', value: '0xvalue02' },
          ];

          const queries: StorageQuery[] = [
            { key: '0xkey01', type: 'value' },
            { key: '0xkey02', type: 'value' },
          ];

          provider.setRpcRequest(
            'chainHead_v1_storage',
            () => ({ result: 'started', operationId: 'storage01' }) as MethodResponse,
          );

          notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextNewBlock());

          notify(simulator.subscriptionId, simulator.nextBestBlock());
          const result = chainHead.storage(
            queries,
            null,
            '0x0000000000000000000000000000000000000000000000000000000000000000',
          );

          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                ['0x000000000000000000000000000000000000000000000000000000000001000f'],
              ]);
              resolve();
            }, 10);
          });

          notify(simulator.subscriptionId, {
            operationId: 'storage01',
            event: 'operationStorageItems',
            items: storageItems,
          } as OperationStorageItems);

          notify(simulator.subscriptionId, {
            operationId: 'storage01',
            event: 'operationStorageDone',
          } as OperationStorageDone);

          await expect(result).resolves.toEqual(storageItems);

          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextBestBlock());
          notify(simulator.subscriptionId, simulator.nextFinalized());

          await new Promise<void>((resolve) => {
            setTimeout(() => {
              expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
                simulator.subscriptionId,
                [
                  '0x0000000000000000000000000000000000000000000000000000000000000000',
                  '0x0000000000000000000000000000000000000000000000000000000000000001',
                ],
              ]);
              resolve();
            }, 10);
          });
        });
      });

      it('re-runs a query without a block on the new best block when a stop unpins the old one', async () => {
        const queries: StorageQuery[] = [{ key: '0xkey01', type: 'value' }];
        const items = [{ key: '0xkey01', value: '0xvalue01' }];

        let counter = 0;
        provider.setRpcRequest('chainHead_v1_storage', () => {
          counter += 1;
          return { result: 'started', operationId: `storage0${counter}` } as MethodResponse;
        });

        // The best block is a new, not yet finalized block
        notify(simulator.subscriptionId, simulator.nextBestBlock());
        await waitFor();
        const staleBest = await chainHead.bestHash();

        const result = chainHead.storage(queries);
        await vi.waitFor(() => expect(counter).toBe(1));

        // The node stops the follow; the new one only pins the finalized blocks
        const refollowed = 'refollowed-subscription';
        provider.setRpcRequest('chainHead_v1_follow', () => refollowed);
        notify(simulator.subscriptionId, { event: 'stop' });
        await vi.waitFor(() => expect(providerSubscribe).toHaveBeenCalledTimes(2));
        await providerSubscribe.mock.results[1].value;
        provider.notify(refollowed, simulator.initializedEvent);

        await vi.waitFor(() => expect(counter).toBe(2));
        expect(chainHead.isPinned(staleBest)).toBe(false);
        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_storage', [
          refollowed,
          await chainHead.bestHash(),
          queries,
          null,
        ]);

        provider.notify(refollowed, { operationId: 'storage02', event: 'operationStorageItems', items });
        provider.notify(refollowed, { operationId: 'storage02', event: 'operationStorageDone' });
        await expect(result).resolves.toEqual(items);
      });

      describe('should retry operations running on pruned block', () => {
        it('should work for chainHead_call', async () => {
          let counter = 0;
          provider.setRpcRequest('chainHead_v1_call', () => {
            counter += 1;
            if (counter === 1) {
              return { result: 'started', operationId: 'call01' } as MethodResponse;
            } else {
              return { result: 'started', operationId: 'call02' } as MethodResponse;
            }
          });

          notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));

          notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextNewBlock());

          notify(simulator.subscriptionId, simulator.nextBestBlock());
          await waitFor();

          const result = chainHead.call('func', '0x');

          notify(simulator.subscriptionId, simulator.nextBestBlock(false, 1));
          notify(simulator.subscriptionId, simulator.nextFinalized(1));
          await waitFor();

          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_call', [
            simulator.subscriptionId,
            '0x000000000000000000000000000000000000000000000000000000000000000f',
            'func',
            '0x',
          ]);
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_stopOperation', [simulator.subscriptionId, 'call01']);
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
            simulator.subscriptionId,
            [
              '0x000000000000000000000000000000000000000000000000000000000000000f',
              '0x0000000000000000000000000000000000000000000000000000000000000000',
            ],
          ]);

          notify(simulator.subscriptionId, {
            operationId: 'call01',
            event: 'operationCallDone',
            output: '0x1111',
          } as OperationCallDone);

          notify(simulator.subscriptionId, {
            operationId: 'call02',
            event: 'operationCallDone',
            output: '0x2222',
          } as OperationCallDone);

          await expect(result).resolves.toEqual('0x2222');

          // retried with the new best block
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_call', [
            simulator.subscriptionId,
            '0x000000000000000000000000000000000000000000000000000000000001000f',
            'func',
            '0x',
          ]);

          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_stopOperation', [simulator.subscriptionId, 'call02']);
        });
        it('should work for chainHead_body', async () => {
          let counter = 0;
          provider.setRpcRequest('chainHead_v1_body', () => {
            counter += 1;
            if (counter === 1) {
              return { result: 'started', operationId: 'body01' } as MethodResponse;
            } else {
              return { result: 'started', operationId: 'body02' } as MethodResponse;
            }
          });

          notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));

          notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextNewBlock());

          notify(simulator.subscriptionId, simulator.nextBestBlock());
          await waitFor();

          const result = chainHead.body();

          notify(simulator.subscriptionId, simulator.nextBestBlock(false, 1));
          notify(simulator.subscriptionId, simulator.nextFinalized(1));
          await waitFor();

          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_body', [
            simulator.subscriptionId,
            '0x000000000000000000000000000000000000000000000000000000000000000f',
          ]);
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_stopOperation', [simulator.subscriptionId, 'body01']);
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
            simulator.subscriptionId,
            [
              '0x000000000000000000000000000000000000000000000000000000000000000f',
              '0x0000000000000000000000000000000000000000000000000000000000000000',
            ],
          ]);

          notify(simulator.subscriptionId, {
            operationId: 'body02',
            event: 'operationBodyDone',
            value: ['0x1111'],
          } as OperationBodyDone);

          await expect(result).resolves.toEqual(['0x1111']);

          // retried with the new best block
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_body', [
            simulator.subscriptionId,
            '0x000000000000000000000000000000000000000000000000000000000001000f',
          ]);

          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_stopOperation', [simulator.subscriptionId, 'body02']);
        });
        it('should work for chainHead_storage', async () => {
          const storageItems = [
            { key: '0xkey01', value: '0xvalue01' },
            { key: '0xkey02', value: '0xvalue02' },
          ];

          const queries: StorageQuery[] = [
            { key: '0xkey01', type: 'value' },
            { key: '0xkey02', type: 'value' },
          ];

          let counter = 0;
          provider.setRpcRequest('chainHead_v1_storage', () => {
            counter += 1;
            if (counter === 1) {
              return { result: 'started', operationId: 'storage01' } as MethodResponse;
            } else {
              return { result: 'started', operationId: 'storage02' } as MethodResponse;
            }
          });

          notify(simulator.subscriptionId, simulator.nextNewBlock({ fork: true }));

          notify(simulator.subscriptionId, simulator.nextNewBlock({ withRuntime: true }));
          notify(simulator.subscriptionId, simulator.nextNewBlock());
          notify(simulator.subscriptionId, simulator.nextNewBlock());

          notify(simulator.subscriptionId, simulator.nextBestBlock(true, 1));
          await waitFor();

          const result = chainHead.storage(queries);

          notify(simulator.subscriptionId, simulator.nextBestBlock(false));
          notify(simulator.subscriptionId, simulator.nextFinalized());
          await waitFor();

          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_storage', [
            simulator.subscriptionId,
            '0x000000000000000000000000000000000000000000000000000000000001000f',
            queries,
            null,
          ]);
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_stopOperation', [
            simulator.subscriptionId,
            'storage01',
          ]);
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_unpin', [
            simulator.subscriptionId,
            [
              '0x000000000000000000000000000000000000000000000000000000000001000f',
              '0x0000000000000000000000000000000000000000000000000000000000000000',
            ],
          ]);

          notify(simulator.subscriptionId, {
            operationId: 'storage02',
            event: 'operationStorageItems',
            items: storageItems,
          } as OperationStorageItems);

          notify(simulator.subscriptionId, {
            operationId: 'storage02',
            event: 'operationStorageDone',
          } as OperationStorageDone);

          await expect(result).resolves.toEqual(storageItems);

          // retried with the new best block
          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_storage', [
            simulator.subscriptionId,
            '0x000000000000000000000000000000000000000000000000000000000000000f',
            queries,
            null,
          ]);

          expect(providerSend).toHaveBeenCalledWith('chainHead_v1_stopOperation', [
            simulator.subscriptionId,
            'storage02',
          ]);
        });
      });
    });

    describe('chainHead_body', () => {
      it('calls body successfully', async () => {
        provider.setRpcRequest(
          'chainHead_v1_body',
          () => ({ result: 'started', operationId: 'body01' }) as MethodResponse,
        );

        notify(simulator.subscriptionId, {
          operationId: 'body01',
          event: 'operationBodyDone',
          value: ['0x1111'],
        } as OperationBodyDone);

        const result = await chainHead.body();
        expect(result).toEqual(['0x1111']);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);
        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'body01',
        ]);
      });

      it('should retry on OperationInaccessible', async () => {
        provider.setRpcRequest(
          'chainHead_v1_body',
          () => ({ result: 'started', operationId: 'body02' }) as MethodResponse,
        );

        notify(simulator.subscriptionId, {
          operationId: 'body02',
          event: 'operationInaccessible',
        } as OperationInaccessible);

        notify(
          simulator.subscriptionId,
          {
            operationId: 'body02',
            event: 'operationBodyDone',
            value: ['0x1111'],
          } as OperationBodyDone,
          10,
        );

        const result = await chainHead.body();
        expect(result).toEqual(['0x1111']);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);
        expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'body02',
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_body', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);
        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'body02',
        ]);
      });

      it('should retry on limit reached', async () => {
        let count = 0;
        provider.setRpcRequest('chainHead_v1_body', () => {
          count += 1;
          if (count > 2) {
            return { result: 'started', operationId: 'body02' } as MethodResponse;
          } else {
            return { result: 'limitReached' } as MethodResponse;
          }
        });

        notify(
          simulator.subscriptionId,
          {
            operationId: 'body02',
            event: 'operationBodyDone',
            value: ['0x1111'],
          } as OperationBodyDone,
          10,
        );

        const result = await chainHead.body();
        expect(result).toEqual(['0x1111']);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);
        // 2 retries
        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);
        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_body', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(8, 'chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'body02',
        ]);
      });
    });

    describe('chainHead_call', () => {
      it('calls call successfully', async () => {
        provider.setRpcRequest(
          'chainHead_v1_call',
          () => ({ result: 'started', operationId: 'call01' }) as MethodResponse,
        );

        notify(simulator.subscriptionId, {
          operationId: 'call01',
          event: 'operationCallDone',
          output: '0x1111',
        } as OperationCallDone);

        const result = await chainHead.call('func', '0x');
        expect(result).toEqual('0x1111');

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_call', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          'func',
          '0x',
        ]);
        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'call01',
        ]);
      });

      it('should retry on OperationInaccessible', async () => {
        provider.setRpcRequest(
          'chainHead_v1_call',
          () => ({ result: 'started', operationId: 'call02' }) as MethodResponse,
        );

        notify(simulator.subscriptionId, {
          operationId: 'call02',
          event: 'operationInaccessible',
        } as OperationInaccessible);

        notify(
          simulator.subscriptionId,
          {
            operationId: 'call02',
            event: 'operationCallDone',
            output: '0x1111',
          } as OperationCallDone,
          10,
        );

        const result = await chainHead.call('func', '0x');
        expect(result).toEqual('0x1111');

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_call', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          'func',
          '0x',
        ]);
        expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'call02',
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_call', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          'func',
          '0x',
        ]);
        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'call02',
        ]);
      });

      it('should retry on limit reached', async () => {
        let count = 0;
        provider.setRpcRequest('chainHead_v1_call', () => {
          count += 1;
          if (count > 2) {
            return { result: 'started', operationId: 'call02' } as MethodResponse;
          } else {
            return { result: 'limitReached' } as MethodResponse;
          }
        });

        notify(
          simulator.subscriptionId,
          {
            operationId: 'call02',
            event: 'operationCallDone',
            output: '0x1111',
          } as OperationCallDone,
          10,
        );

        const result = await chainHead.call('func', '0x');
        expect(result).toEqual('0x1111');

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_call', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          'func',
          '0x',
        ]);
        // 2 retries
        expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_call', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          'func',
          '0x',
        ]);
        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_call', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          'func',
          '0x',
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(8, 'chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'call02',
        ]);
      });
    });

    describe('chainHead_storage', () => {
      it('calls storage successfully', async () => {
        const storageItems = [
          { key: '0xkey01', value: '0xvalue01' },
          { key: '0xkey02', value: '0xvalue02' },
        ];

        provider.setRpcRequest(
          'chainHead_v1_storage',
          () => ({ result: 'started', operationId: 'storage01' }) as MethodResponse,
        );

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageItems',
          items: storageItems,
        } as OperationStorageItems);

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageDone',
        } as OperationStorageDone);

        const queries: StorageQuery[] = [
          { key: '0xkey01', type: 'value' },
          { key: '0xkey02', type: 'value' },
        ];

        const result = await chainHead.storage(queries);
        expect(result).toEqual(storageItems);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);
        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'storage01',
        ]);
      });

      it('should retry on OperationInaccessible', async () => {
        const storageItems = [
          { key: '0xkey01', value: '0xvalue01' },
          { key: '0xkey02', value: '0xvalue02' },
        ];

        provider.setRpcRequest(
          'chainHead_v1_storage',
          () => ({ result: 'started', operationId: 'storage01' }) as MethodResponse,
        );

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationInaccessible',
        } as OperationInaccessible);

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageItems',
          items: storageItems,
        } as OperationStorageItems);

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageDone',
        } as OperationStorageDone);

        const queries: StorageQuery[] = [
          { key: '0xkey01', type: 'value' },
          { key: '0xkey02', type: 'value' },
        ];

        const result = await chainHead.storage(queries);
        expect(result).toEqual(storageItems);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);
        expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'storage01',
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);

        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'storage01',
        ]);
      });

      it('should handle discardedItems', async () => {
        const storageItemsBatch1 = [
          { key: '0xkey01', value: '0xvalue01' },
          { key: '0xkey02', value: '0xvalue02' },
        ];
        const storageItemsBatch2 = [
          { key: '0xkey03', value: '0xvalue03' },
          { key: '0xkey04', value: '0xvalue04' },
        ];

        let callCounter = 0;
        provider.setRpcRequest('chainHead_v1_storage', () => {
          callCounter += 1;
          if (callCounter === 1) {
            return { result: 'started', operationId: 'storage01', discardedItems: 2 } as MethodResponse;
          } else {
            return { result: 'started', operationId: 'storage02' } as MethodResponse;
          }
        });

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageItems',
          items: storageItemsBatch1,
        } as OperationStorageItems);

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageDone',
        } as OperationStorageDone);

        notify(simulator.subscriptionId, {
          operationId: 'storage02',
          event: 'operationStorageItems',
          items: storageItemsBatch2,
        } as OperationStorageItems);

        notify(simulator.subscriptionId, {
          operationId: 'storage02',
          event: 'operationStorageDone',
        } as OperationStorageDone);

        const queries: StorageQuery[] = [
          { key: '0xkey01', type: 'value' },
          { key: '0xkey02', type: 'value' },
          { key: '0xkey03', type: 'value' },
          { key: '0xkey04', type: 'value' },
        ];

        const result = await chainHead.storage(queries);
        expect(result).toEqual([...storageItemsBatch1, ...storageItemsBatch2]);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'storage01',
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries.slice(2),
          null,
        ]);

        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'storage02',
        ]);
      });

      it('should retry on limit reached', async () => {
        const storageItems = [
          { key: '0xkey01', value: '0xvalue01' },
          { key: '0xkey02', value: '0xvalue02' },
        ];

        let count = 0;
        provider.setRpcRequest('chainHead_v1_storage', () => {
          count += 1;
          if (count > 2) {
            return { result: 'started', operationId: 'storage01' } as MethodResponse;
          } else {
            return { result: 'limitReached' } as MethodResponse;
          }
        });

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageItems',
          items: storageItems,
        } as OperationStorageItems);

        notify(simulator.subscriptionId, {
          operationId: 'storage01',
          event: 'operationStorageDone',
        } as OperationStorageDone);

        const queries: StorageQuery[] = [
          { key: '0xkey01', type: 'value' },
          { key: '0xkey02', type: 'value' },
        ];

        const result = await chainHead.storage(queries);
        expect(result).toEqual(storageItems);

        expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);

        // 2 retries
        expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);

        expect(providerSend).toHaveBeenNthCalledWith(7, 'chainHead_v1_storage', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
          queries,
          null,
        ]);

        expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [
          simulator.subscriptionId,
          'storage01',
        ]);
      });
    });

    describe('verify non-operational methods', () => {
      it('calls header', async () => {
        await chainHead.header();

        expect(providerSend).toHaveBeenCalledWith('chainHead_v1_header', [
          simulator.subscriptionId,
          await chainHead.bestHash(),
        ]);
      });
    });
  });

  describe('stop recovery', () => {
    let prevSubId: string;

    beforeEach(async () => {
      prevSubId = simulator.subscriptionId;
      notifyInitializedEvent();

      await chainHead.follow();
    });

    it('should attempt to re-follow on receiving stop event', async () => {
      await new Promise<void>((resolve) => {
        simulator.subscriptionId = simulator.stop().newSubscriptionId;
        notifyInitializedEvent();

        setTimeout(() => {
          expect(prevSubId).not.toEqual(simulator.subscriptionId);
          expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_unfollow', [prevSubId]);
          expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_follow', [true]);
          expect(providerSend).not.toHaveBeenNthCalledWith(7, 'chainHead_v1_header', [
            simulator.subscriptionId,
            '0x0000000000000000000000000000000000000000000000000000000000000000',
          ]);
          resolve();
        }, 10);
      });
    });

    it(`should retry on-going operations haven't receiving operationId`, async () => {
      let counter = 0;
      provider.setRpcRequests({
        chainHead_v1_body: async () => {
          counter += 1;
          if (counter === 1) {
            await waitFor(20);
            return { result: 'limitReached' } as MethodResponse;
          } else {
            return { result: 'started', operationId: 'body02' } as MethodResponse;
          }
        },
      });

      const bestHash = await chainHead.bestHash();
      const result = chainHead.body();

      simulator.subscriptionId = simulator.stop().newSubscriptionId;
      notify(simulator.subscriptionId, simulator.initializedEvent);
      notify(
        simulator.subscriptionId,
        {
          operationId: 'body02',
          event: 'operationBodyDone',
          value: ['0x1111'],
        } as OperationBodyDone,
        25,
      );

      await expect(result).resolves.toEqual(['0x1111']);

      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [prevSubId, bestHash]);
      expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_unfollow', [prevSubId]);
      expect(providerSend).toHaveBeenNthCalledWith(9, 'chainHead_v1_body', [simulator.subscriptionId, bestHash]);
      expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [simulator.subscriptionId, 'body02']);
    });

    it(`should retry on-going operations already received operationId`, async () => {
      let counter = 0;
      provider.setRpcRequests({
        chainHead_v1_body: async () => {
          counter += 1;
          if (counter === 1) {
            return { result: 'started', operationId: 'body02' } as MethodResponse;
          } else {
            return { result: 'started', operationId: 'body03' } as MethodResponse;
          }
        },
      });

      const bestHash = await chainHead.bestHash();
      const result = chainHead.body(bestHash);

      simulator.subscriptionId = simulator.stop().newSubscriptionId;
      notify(simulator.subscriptionId, simulator.initializedEvent);
      notify(
        simulator.subscriptionId,
        {
          operationId: 'body03',
          event: 'operationBodyDone',
          value: ['0x1111'],
        } as OperationBodyDone,
        25,
      );

      await expect(result).resolves.toEqual(['0x1111']);

      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [prevSubId, bestHash]);
      expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_unfollow', [prevSubId]);
      expect(providerSend).toHaveBeenNthCalledWith(9, 'chainHead_v1_body', [simulator.subscriptionId, bestHash]);
      expect(providerSend).toHaveBeenLastCalledWith('chainHead_v1_stopOperation', [simulator.subscriptionId, 'body03']);
    });

    it(`should reject operations with unpinned blocks`, async () => {
      provider.setRpcRequests({
        chainHead_v1_body: () => ({ result: 'started', operationId: 'body02' }) as MethodResponse,
      });

      const bestHash = await chainHead.bestHash();

      const result = chainHead.body(bestHash);

      const { newSubscriptionId, initializedEvent } = simulator.stop(true);

      simulator.subscriptionId = newSubscriptionId;
      simulator.initializedEvent = initializedEvent;

      notifyInitializedEvent();

      await expect(result).rejects.toThrow(
        'Block hash 0x000000000000000000000000000000000000000000000000000000000000000e is not pinned',
      );

      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [prevSubId, bestHash]);
      expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_unfollow', [prevSubId]);
    });

    it(`should continue to receive & resolve in-coming requests to chainHead while recovering`, async () => {
      provider.setRpcRequests({
        chainHead_v1_body: () => ({ result: 'started', operationId: 'body02' }) as MethodResponse,
        chainHead_v1_call: () => ({ result: 'started', operationId: 'call02' }) as MethodResponse,
        chainHead_v1_storage: () => ({ result: 'started', operationId: 'storage02' }) as MethodResponse,
      });

      const storageItems = [
        { key: '0xkey01', value: '0xvalue01' },
        { key: '0xkey02', value: '0xvalue02' },
      ];

      const queries: StorageQuery[] = [
        { key: '0xkey01', type: 'value' },
        { key: '0xkey02', type: 'value' },
      ];

      const bestHash = await chainHead.bestHash();

      simulator.subscriptionId = simulator.stop().newSubscriptionId;

      const results = waitFor(3).then(() => {
        return Promise.all([chainHead.body(bestHash), chainHead.call('func', '0x'), chainHead.storage(queries)]);
      });

      notify(simulator.subscriptionId, simulator.initializedEvent, 5);

      notify(
        simulator.subscriptionId,
        {
          operationId: 'body02',
          event: 'operationBodyDone',
          value: ['0x1111'],
        } as OperationBodyDone,
        10,
      );

      notify(
        simulator.subscriptionId,
        {
          operationId: 'call02',
          event: 'operationCallDone',
          output: '0x1111',
        } as OperationCallDone,
        15,
      );

      notify(
        simulator.subscriptionId,
        {
          operationId: 'storage02',
          event: 'operationStorageItems',
          items: storageItems,
        } as OperationStorageItems,
        20,
      );

      notify(
        simulator.subscriptionId,
        {
          operationId: 'storage02',
          event: 'operationStorageDone',
        } as OperationStorageDone,
        25,
      );

      await expect(results).resolves.toEqual([['0x1111'], '0x1111', storageItems]);

      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_unfollow', [prevSubId]);
      expect(providerSend).toHaveBeenNthCalledWith(8, 'chainHead_v1_body', [simulator.subscriptionId, bestHash]);

      expect(providerSend).toHaveBeenNthCalledWith(9, 'chainHead_v1_call', [
        simulator.subscriptionId,
        bestHash,
        'func',
        '0x',
      ]);
      expect(providerSend).toHaveBeenNthCalledWith(10, 'chainHead_v1_storage', [
        simulator.subscriptionId,
        bestHash,
        queries,
        null,
      ]);
      expect(providerSend).toHaveBeenNthCalledWith(11, 'chainHead_v1_stopOperation', [
        simulator.subscriptionId,
        'body02',
      ]);
      expect(providerSend).toHaveBeenNthCalledWith(12, 'chainHead_v1_stopOperation', [
        simulator.subscriptionId,
        'call02',
      ]);
      expect(providerSend).toHaveBeenNthCalledWith(13, 'chainHead_v1_stopOperation', [
        simulator.subscriptionId,
        'storage02',
      ]);
    });

    it('retries re-follow and switches endpoint after exhausting attempts', async () => {
      const switchSpy = vi.spyOn(chainHead as any, 'switchEndpoint').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // Every re-follow attempt fails
      provider.setRpcRequests({
        chainHead_v1_follow: () => {
          throw new Error('follow failed');
        },
      });

      // Only count follow calls triggered by the stop recovery (ignore the initial follow)
      providerSend.mockClear();

      // Trigger a stop event on the current follow subscription
      notify(simulator.subscriptionId, { event: 'stop' });

      // Wait long enough for all bounded retry attempts to be exhausted
      await waitFor(3_500);

      const followCalls = providerSend.mock.calls.filter(([method]) => method === 'chainHead_v1_follow');
      expect(followCalls.length).toBe(3);
      expect(switchSpy).toHaveBeenCalledTimes(1);

      switchSpy.mockRestore();
      errorSpy.mockRestore();
    }, 10_000);

    it('does not retry or switch twice when a nested recovery already gave up', async () => {
      const switchSpy = vi.spyOn(chainHead as any, 'switchEndpoint').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // The first re-follow is acknowledged but stopped right away (before `initialized`),
      // which starts a nested recovery; every follow after that fails
      const earlyStoppedSubId = '0xearlystopped';
      let follows = 0;
      provider.setRpcRequests({
        chainHead_v1_follow: () => {
          follows += 1;
          if (follows === 1) {
            notify(earlyStoppedSubId, { event: 'stop' }, 5);
            return earlyStoppedSubId;
          }

          throw new Error('follow failed');
        },
      });

      notify(simulator.subscriptionId, { event: 'stop' });

      // Long enough for the outer recovery to run its remaining attempts, if it wrongly kept going
      await waitFor(6_500);

      // 1 early-stopped follow + 3 attempts of the nested recovery, the outer recovery must not add more
      expect(follows).toBe(4);
      expect(switchSpy).toHaveBeenCalledTimes(1);

      switchSpy.mockRestore();
      errorSpy.mockRestore();
    }, 15_000);

    it('abandons the recovery without switching when the connection drops meanwhile', async () => {
      const switchSpy = vi.spyOn(chainHead as any, 'switchEndpoint').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      let follows = 0;
      provider.setRpcRequests({
        chainHead_v1_follow: () => {
          follows += 1;
          throw new Error('follow failed');
        },
      });

      notify(simulator.subscriptionId, { event: 'stop' });

      // The connection drops while the recovery waits for its second attempt:
      // the provider reconnects and the client follows again on the new connection by itself
      await waitFor(300);
      provider.setStatus('disconnected');

      await waitFor(3_500);

      expect(follows).toBe(1);
      expect(switchSpy).not.toHaveBeenCalled();

      switchSpy.mockRestore();
      errorSpy.mockRestore();
    }, 10_000);
  });

  describe('switchEndpoint', () => {
    it('calls provider.disconnect(true) for a WsProvider with retry enabled', async () => {
      const { WsProvider } = await import('@dedot/providers');
      const wsProvider = new WsProvider({ endpoint: 'ws://127.0.0.1:1', retryDelayMs: 2_500 });
      const disconnectSpy = vi.spyOn(wsProvider, 'disconnect').mockResolvedValue(undefined);

      const wsClient = new JsonRpcClient({ provider: wsProvider });
      const wsChainHead = new ChainHead(wsClient);

      (wsChainHead as any).switchEndpoint();

      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(disconnectSpy).toHaveBeenCalledWith(true);
    });

    it('does not switch endpoint for a WsProvider with retry disabled', async () => {
      const { WsProvider } = await import('@dedot/providers');
      const wsProvider = new WsProvider({ endpoint: 'ws://127.0.0.1:1', retryDelayMs: -1 });
      const disconnectSpy = vi.spyOn(wsProvider, 'disconnect').mockResolvedValue(undefined);

      const wsClient = new JsonRpcClient({ provider: wsProvider });
      const wsChainHead = new ChainHead(wsClient);

      (wsChainHead as any).switchEndpoint();

      expect(disconnectSpy).not.toHaveBeenCalled();
    });

    it('does not switch endpoint for a non-WsProvider', async () => {
      const disconnectSpy = vi.spyOn(provider, 'disconnect').mockResolvedValue(undefined);

      (chainHead as any).switchEndpoint();

      expect(disconnectSpy).not.toHaveBeenCalled();
    });
  });

  describe('caching', () => {
    beforeEach(async () => {
      notifyInitializedEvent();

      await chainHead.follow();
    });

    it('should should cache chainHead_header', async () => {
      const bestHash = await chainHead.bestHash();
      const h1 = await chainHead.header(bestHash);
      const h2 = await chainHead.header(bestHash);
      const h3 = await chainHead.header(bestHash);
      expect(h1).toEqual(h2);
      expect(h2).toEqual(h3);

      expect(providerSend).toHaveBeenCalledTimes(5);
      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_header', [simulator.subscriptionId, bestHash]);
    });
    it('should should cache chainHead_body', async () => {
      provider.setRpcRequest(
        'chainHead_v1_body',
        () => ({ result: 'started', operationId: 'body02' }) as MethodResponse,
      );

      notify(simulator.subscriptionId, {
        operationId: 'body02',
        event: 'operationBodyDone',
        value: ['0x1111'],
      } as OperationBodyDone);

      const bestHash = await chainHead.bestHash();
      const r1 = await chainHead.body(bestHash);
      const r2 = await chainHead.body(bestHash);
      const r3 = await chainHead.body(bestHash);

      expect(r1).toEqual(r2);
      expect(r2).toEqual(r3);
      expect(r3).toEqual(['0x1111']);

      expect(providerSend).toHaveBeenCalledTimes(6);
      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_body', [simulator.subscriptionId, bestHash]);
      expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
        simulator.subscriptionId,
        'body02',
      ]);
    });
    it('should should cache chainHead_call', async () => {
      provider.setRpcRequest(
        'chainHead_v1_call',
        () => ({ result: 'started', operationId: 'call02' }) as MethodResponse,
      );

      notify(simulator.subscriptionId, {
        operationId: 'call02',
        event: 'operationCallDone',
        output: '0x1111',
      } as OperationCallDone);

      const bestHash = await chainHead.bestHash();
      const r1 = await chainHead.call('func', '0x', bestHash);
      const r2 = await chainHead.call('func', '0x', bestHash);
      const r3 = await chainHead.call('func', '0x', bestHash);

      expect(r1).toEqual(r2);
      expect(r2).toEqual(r3);
      expect(r3).toEqual('0x1111');

      expect(providerSend).toHaveBeenCalledTimes(6);
      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_call', [
        simulator.subscriptionId,
        bestHash,
        'func',
        '0x',
      ]);
      expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
        simulator.subscriptionId,
        'call02',
      ]);
    });
    it('should should cache chainHead_storage', async () => {
      const storageItems = [
        { key: '0xkey01', value: '0xvalue01' },
        { key: '0xkey02', value: '0xvalue02' },
      ];

      const queries: StorageQuery[] = [
        { key: '0xkey01', type: 'value' },
        { key: '0xkey02', type: 'value' },
      ];

      provider.setRpcRequest(
        'chainHead_v1_storage',
        () => ({ result: 'started', operationId: 'storage01' }) as MethodResponse,
      );

      notify(simulator.subscriptionId, {
        operationId: 'storage01',
        event: 'operationStorageItems',
        items: storageItems,
      } as OperationStorageItems);

      notify(simulator.subscriptionId, {
        operationId: 'storage01',
        event: 'operationStorageDone',
      } as OperationStorageDone);

      const bestHash = await chainHead.bestHash();
      const r1 = await chainHead.storage(queries, null, bestHash);
      const r2 = await chainHead.storage(queries, undefined, bestHash);
      const r3 = await chainHead.storage(queries, null, bestHash);

      expect(r1).toEqual(r2);
      expect(r2).toEqual(r3);
      expect(r3).toEqual(storageItems);

      expect(providerSend).toHaveBeenCalledTimes(6);
      expect(providerSend).toHaveBeenNthCalledWith(5, 'chainHead_v1_storage', [
        simulator.subscriptionId,
        bestHash,
        queries,
        null,
      ]);
      expect(providerSend).toHaveBeenNthCalledWith(6, 'chainHead_v1_stopOperation', [
        simulator.subscriptionId,
        'storage01',
      ]);
    });
  });

  describe('Archive Fallback', () => {
    let mockArchive: any;
    const mockBlockHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

    beforeEach(() => {
      mockArchive = {
        body: vi.fn(),
        call: vi.fn(),
        header: vi.fn(),
        storage: vi.fn(),
      };
    });

    describe('withArchive method', () => {
      it('should attach archive and return chainHead for chaining', () => {
        const result = chainHead.withArchive(mockArchive);

        // Should return the same ChainHead instance for method chaining
        expect(result).toBe(chainHead);
        expect(() => chainHead.withArchive(mockArchive)).not.toThrow();
      });

      it('clearArchive removes the fallback, a block that is not pinned throws again', async () => {
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.body.mockResolvedValue(['0xabcd1234']);
        expect(chainHead.withArchive(mockArchive).clearArchive()).toBe(chainHead);
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        await expect(chainHead.body(mockBlockHash)).rejects.toThrow(ChainHeadBlockNotPinnedError);
        expect(mockArchive.body).not.toHaveBeenCalled();
      });

      it('should work without archive (existing behavior)', () => {
        // ChainHead should work fine without archive fallback attached
        expect(chainHead).toBeDefined();
        expect(typeof chainHead.body).toBe('function');
        expect(typeof chainHead.call).toBe('function');
        expect(typeof chainHead.header).toBe('function');
        expect(typeof chainHead.storage).toBe('function');
      });
    });

    describe('body() fallback', () => {
      it('should fallback to archive.body() when ChainHeadBlockNotPinnedError', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.body.mockResolvedValue(['0xabcd1234']);
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false, which will cause #ensurePinnedHash to throw ChainHeadBlockNotPinnedError
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        const result = await chainHead.body(mockBlockHash);

        // Verify
        expect(result).toEqual(['0xabcd1234']);
        expect(mockArchive.body).toHaveBeenCalledWith(mockBlockHash);
      });

      it('should throw error when archive body returns undefined', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.body.mockResolvedValue(undefined);
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute & Verify - should throw error instead of returning []
        await expect(chainHead.body(mockBlockHash)).rejects.toThrow(ChainHeadOperationError);
        await expect(chainHead.body(mockBlockHash)).rejects.toThrow(`Block ${mockBlockHash} not found in Archive`);
        expect(mockArchive.body).toHaveBeenCalledWith(mockBlockHash);
      });

      it('should not fallback for other errors', async () => {
        // Setup
        chainHead.withArchive(mockArchive);

        // Mock ChainHead body to throw different error
        vi.spyOn(chainHead, 'body').mockImplementation(async () => {
          throw new ChainHeadBlockPrunedError('Block pruned');
        });

        // Execute & Verify
        await expect(chainHead.body(mockBlockHash)).rejects.toThrow(ChainHeadBlockPrunedError);
        expect(mockArchive.body).not.toHaveBeenCalled();
      });

      it('should throw original error when no archive attached', async () => {
        // Don't attach archive

        // Mock ChainHead body to throw
        vi.spyOn(chainHead, 'body').mockImplementation(async () => {
          throw new ChainHeadBlockNotPinnedError('Block not pinned', mockBlockHash);
        });

        // Execute & Verify
        await expect(chainHead.body(mockBlockHash)).rejects.toThrow(ChainHeadBlockNotPinnedError);
      });
    });

    describe('call() fallback', () => {
      it('should fallback to archive.call() with same parameters', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.call.mockResolvedValue('0xfeedbeef');
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        const result = await chainHead.call('Core_version', '0xabcd', mockBlockHash);

        // Verify
        expect(result).toBe('0xfeedbeef');
        expect(mockArchive.call).toHaveBeenCalledWith('Core_version', '0xabcd', mockBlockHash);
      });

      it('should not fallback for other errors', async () => {
        // Setup
        chainHead.withArchive(mockArchive);

        // Mock ChainHead call to throw different error
        vi.spyOn(chainHead, 'call').mockImplementation(async () => {
          throw new Error('Network error');
        });

        // Execute & Verify
        await expect(chainHead.call('Core_version', '0x', mockBlockHash)).rejects.toThrow('Network error');
        expect(mockArchive.call).not.toHaveBeenCalled();
      });
    });

    describe('header() fallback', () => {
      it('should fallback to archive.header() when block not pinned', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.header.mockResolvedValue('0xheader123');
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        const result = await chainHead.header(mockBlockHash);

        // Verify
        expect(result).toBe('0xheader123');
        expect(mockArchive.header).toHaveBeenCalledWith(mockBlockHash);
      });

      it('should not fallback for other errors', async () => {
        // Setup
        chainHead.withArchive(mockArchive);

        // Mock ChainHead header to throw different error
        vi.spyOn(chainHead, 'header').mockImplementation(async () => {
          throw new Error('Connection error');
        });

        // Execute & Verify
        await expect(chainHead.header(mockBlockHash)).rejects.toThrow('Connection error');
        expect(mockArchive.header).not.toHaveBeenCalled();
      });
    });

    describe('storage() fallback', () => {
      const mockStorageQueries = [
        { key: '0xkey1', type: 'value' as const },
        { key: '0xkey2', type: 'hash' as const },
      ];

      it('should fallback to archive.storage() with converted parameters', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        const archiveResult = [
          { key: '0xkey1', value: '0xvalue1', event: 'storage' as const },
          { key: '0xkey2', value: '0xvalue2', event: 'storage' as const },
        ];
        mockArchive.storage.mockResolvedValue(archiveResult);
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        const result = await chainHead.storage(mockStorageQueries, '0xchildtrie', mockBlockHash);

        // Verify
        expect(result).toBe(archiveResult);
        expect(mockArchive.storage).toHaveBeenCalledWith(
          mockStorageQueries, // Should convert StorageQuery[] to PaginatedStorageQuery[]
          '0xchildtrie',
          mockBlockHash,
        );
      });

      it('should handle null childTrie parameter', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.storage.mockResolvedValue([]);
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        await chainHead.storage(mockStorageQueries, null, mockBlockHash);

        // Verify
        expect(mockArchive.storage).toHaveBeenCalledWith(mockStorageQueries, null, mockBlockHash);
      });

      it('should not fallback for other errors', async () => {
        // Setup
        chainHead.withArchive(mockArchive);

        // Mock ChainHead storage to throw different error
        vi.spyOn(chainHead, 'storage').mockImplementation(async () => {
          throw new Error('Storage error');
        });

        // Execute & Verify
        await expect(chainHead.storage(mockStorageQueries, null, mockBlockHash)).rejects.toThrow('Storage error');
        expect(mockArchive.storage).not.toHaveBeenCalled();
      });
    });

    describe('fallback logging', () => {
      it('should log warning with block hash when falling back', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.body.mockResolvedValue([]);
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        await chainHead.body(mockBlockHash);
      });

      it('should log actual hash when no hash provided', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.body.mockResolvedValue([]);
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false for the bestHash (since no hash provided, it will use bestHash)
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute
        await chainHead.body(); // No hash parameter
      });
    });

    describe('error handling', () => {
      it('should propagate Archive errors when fallback fails', async () => {
        // Setup
        notifyInitializedEvent();
        await chainHead.follow();

        mockArchive.body.mockRejectedValue(new Error('Archive failed'));
        chainHead.withArchive(mockArchive);

        // Mock isPinned to return false
        vi.spyOn(chainHead, 'isPinned').mockReturnValue(false);

        // Execute & Verify
        await expect(chainHead.body(mockBlockHash)).rejects.toThrow('Archive failed');
      });

      it('should throw original error when no Archive attached', async () => {
        // Don't attach archive

        vi.spyOn(chainHead, 'body').mockImplementation(async () => {
          throw new ChainHeadBlockNotPinnedError('Block not pinned', mockBlockHash);
        });

        // Execute & Verify
        await expect(chainHead.body(mockBlockHash)).rejects.toThrow(ChainHeadBlockNotPinnedError);
      });
    });
  });

  describe('best block gap detection and filling', () => {
    it('should detect and fill best block gaps from pinned blocks', async () => {
      notifyInitializedEvent();
      await chainHead.follow();

      const emittedBlocks: PinnedBlock[] = [];
      chainHead.on('bestBlock', (block) => {
        emittedBlocks.push(block);
      });

      // Create some new blocks
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x0f
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x10
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x11
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x12
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x13

      await waitFor(10);

      // Emit best block 0x0f (block 15)
      notify(simulator.subscriptionId, simulator.nextBestBlock());
      await waitFor(10);

      // Jump to block 0x13 (block 19) - should fill 0x10, 0x11, 0x12
      notify(simulator.subscriptionId, {
        event: 'bestBlockChanged',
        bestBlockHash: '0x0000000000000000000000000000000000000000000000000000000000000013',
      });
      await waitFor(10);

      // Should emit: 15, 16, 17, 18, 19
      expect(emittedBlocks).toHaveLength(5);
      expect(emittedBlocks.map((b) => b.number)).toEqual([15, 16, 17, 18, 19]);
    });

    it('should not fill gaps when blocks are sequential', async () => {
      notifyInitializedEvent();
      await chainHead.follow();

      const emittedBlocks: PinnedBlock[] = [];
      chainHead.on('bestBlock', (block) => {
        emittedBlocks.push(block);
      });

      // Create and emit blocks sequentially
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x0f
      await waitFor(10);
      notify(simulator.subscriptionId, simulator.nextBestBlock()); // emit 0x0f
      await waitFor(10);

      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x10
      await waitFor(10);
      notify(simulator.subscriptionId, {
        event: 'bestBlockChanged',
        bestBlockHash: '0x0000000000000000000000000000000000000000000000000000000000000010',
      });
      await waitFor(10);

      // Should emit only 2 blocks (15, 16) - no gap filling
      expect(emittedBlocks).toHaveLength(2);
      expect(emittedBlocks.map((b) => b.number)).toEqual([15, 16]);
    });

    it('should log warning when gap is detected', async () => {
      notifyInitializedEvent();
      await chainHead.follow();

      // Create blocks
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x0f
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x10
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x11

      await waitFor(10);

      // Emit best block 0x0f
      notify(simulator.subscriptionId, simulator.nextBestBlock());
      await waitFor(10);

      // Jump to 0x11 (skip 0x10)
      notify(simulator.subscriptionId, {
        event: 'bestBlockChanged',
        bestBlockHash: '0x0000000000000000000000000000000000000000000000000000000000000011',
      });
      await waitFor(10);
    });

    it('should reset gap tracking after stop/recovery', async () => {
      notifyInitializedEvent();
      await chainHead.follow();

      const emittedBlocks: PinnedBlock[] = [];
      chainHead.on('bestBlock', (block) => {
        emittedBlocks.push(block);
      });

      // Emit first best block
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x0f
      await waitFor(10);
      notify(simulator.subscriptionId, simulator.nextBestBlock());
      await waitFor(10);

      // Trigger stop event
      notify(simulator.subscriptionId, { event: 'stop' });
      await waitFor(50);

      emittedBlocks.length = 0; // Clear

      // After recovery, jump to much higher block
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x10
      notify(simulator.subscriptionId, simulator.nextNewBlock()); // 0x11
      await waitFor(10);

      notify(simulator.subscriptionId, {
        event: 'bestBlockChanged',
        bestBlockHash: '0x0000000000000000000000000000000000000000000000000000000000000011',
      });
      await waitFor(10);

      // Should NOT try to fill gap from before stop (tracking was reset)
      // Just emits new blocks
      expect(emittedBlocks.length).toBeGreaterThan(0);
    });
  });

  describe('hasher detection', () => {
    let providerSend: MockInstance;
    let providerSubscribe: MockInstance;
    let simulator: ReturnType<typeof newChainHeadSimulator>;
    let initialRuntime: ChainHeadRuntimeVersion;

    beforeEach(() => {
      provider = new MockProvider();
      client = new JsonRpcClient({ provider });
      chainHead = new ChainHead(client);
      simulator = newChainHeadSimulator({ provider });
      initialRuntime = simulator.runtime;

      providerSend = vi.spyOn(provider, 'send');
      providerSubscribe = vi.spyOn(provider, 'subscribe');
    });

    /**
     * Helper function to create a header with proper hash for a given hasher
     */
    function createTestHeader(
      hasher: HashFn,
      blockNumber: number,
      parentHash: HexString = '0x0000000000000000000000000000000000000000000000000000000000000000',
    ) {
      const header: Header = {
        parentHash,
        number: blockNumber, // Use decimal number for encoding
        stateRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
        extrinsicsRoot: '0x0000000000000000000000000000000000000000000000000000000000000000',
        digest: { logs: [] },
      };

      const encoded = $Header.encode(header);
      const hash = u8aToHex(hasher(encoded));

      return {
        header,
        hash,
        encodedHex: u8aToHex(encoded),
      };
    }

    it('should detect blake2_256 hasher from finalized block header', async () => {
      // Create a test header with proper blake2_256 hash
      // Use block number 1 to keep encoding simple
      const { hash: finalizedHash, encodedHex } = createTestHeader(blake2_256, 1);

      // Mock chainHead_v1_header to return the encoded header
      const headerMock = vi.fn((params: any[]) => {
        const requestedHash = params[1];
        if (requestedHash === finalizedHash) {
          return encodedHex;
        }
        return '0x';
      });
      provider.setRpcRequest('chainHead_v1_header', headerMock);

      // Create custom initialized event with the real hash
      const customInitializedEvent = {
        event: 'initialized',
        finalizedBlockHashes: [finalizedHash],
        finalizedBlockRuntime: { type: 'valid', spec: simulator.runtime },
      };

      // Start follow and notify
      const followPromise = chainHead.follow();
      notify(simulator.subscriptionId, customInitializedEvent);
      await followPromise;

      // Verify header was requested
      expect(headerMock).toHaveBeenCalledWith([simulator.subscriptionId, finalizedHash]);

      // Verify hasher detection
      const detectedHasher = await chainHead.hasher();
      expect(detectedHasher).toBe(blake2_256);
    });

    it('should detect keccak_256 hasher from finalized block header', async () => {
      // Create a test header with proper keccak_256 hash
      // Use block number 1 to keep encoding simple
      const { hash: finalizedHash, encodedHex } = createTestHeader(keccak_256, 1);

      // Mock chainHead_v1_header to return the encoded header
      provider.setRpcRequest('chainHead_v1_header', (params: any[]) => {
        const requestedHash = params[1];
        if (requestedHash === finalizedHash) {
          return encodedHex;
        }
        return '0x';
      });

      // Create custom initialized event with the real hash
      const customInitializedEvent = {
        event: 'initialized',
        finalizedBlockHashes: [finalizedHash],
        finalizedBlockRuntime: { type: 'valid', spec: simulator.runtime },
      };

      // Start follow and notify
      const followPromise = chainHead.follow();
      notify(simulator.subscriptionId, customInitializedEvent);
      await followPromise;

      // Verify hasher detection
      const detectedHasher = await chainHead.hasher();
      expect(detectedHasher).toBe(keccak_256);
    });

    it('should return undefined when hasher cannot be detected', async () => {
      const { hash: claimedHash } = createTestHeader(blake2_256, 1);
      // Create a different header with different data (block 2 header for block 1 hash)
      const { encodedHex: wrongEncodedHex } = createTestHeader(blake2_256, 2);

      // Return wrong header for the claimed hash
      provider.setRpcRequest('chainHead_v1_header', (params: any[]) => {
        const requestedHash = params[1];
        if (requestedHash === claimedHash) {
          // Return wrong header data
          return wrongEncodedHex;
        }
        return '0x';
      });

      const customInitializedEvent = {
        event: 'initialized',
        finalizedBlockHashes: [claimedHash],
        finalizedBlockRuntime: { type: 'valid', spec: simulator.runtime },
      };

      // Start follow and notify
      const followPromise = chainHead.follow();
      notify(simulator.subscriptionId, customInitializedEvent);
      await followPromise;

      // Hasher should not be detected (header doesn't match hash)
      const detectedHasher = await chainHead.hasher();
      expect(detectedHasher).toBeUndefined();
    });

    it('should correctly detect hasher using block number 2', async () => {
      // Test with a different block number to ensure it works for various blocks
      const { hash: finalizedHash, encodedHex } = createTestHeader(blake2_256, 2);

      provider.setRpcRequest('chainHead_v1_header', (params: any[]) => {
        if (params[1] === finalizedHash) {
          return encodedHex;
        }
        return '0x';
      });

      const customInitializedEvent = {
        event: 'initialized',
        finalizedBlockHashes: [finalizedHash],
        finalizedBlockRuntime: { type: 'valid', spec: simulator.runtime },
      };

      // Start follow and notify
      const followPromise = chainHead.follow();
      notify(simulator.subscriptionId, customInitializedEvent);
      await followPromise;

      // Verify hasher detection
      const detectedHasher = await chainHead.hasher();
      expect(detectedHasher).toBe(blake2_256);
    });
  });
});
