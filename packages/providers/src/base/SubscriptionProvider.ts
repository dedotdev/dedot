import { deferred, Deferred, EventEmitter, LRUCache } from '@dedot/utils';
import { JsonRpcError } from '../error.js';
import {
  ConnectionStatus,
  JsonRpcProvider,
  JsonRpcRequest,
  JsonRpcRequestId,
  JsonRpcResponse,
  JsonRpcResponseNotification,
  ProviderEvent,
  JsonRpcSubscription,
  JsonRpcSubscriptionCallback,
  JsonRpcSubscriptionInput,
} from '../types.js';

interface RequestState<T = any> {
  defer: Deferred<T>;
  request: JsonRpcRequest;
  from: number; // when the request was sent
}

interface SubscriptionState {
  input: JsonRpcSubscriptionInput;
  callback: JsonRpcSubscriptionCallback;
  subscription: JsonRpcSubscription;
}

const UNSUBSCRIBED_SUBKEYS_CAPACITY = 1024;
const UNSUBSCRIBED_SUBKEYS_TTL = 60_000; // 1 minute

/**
 * @name SubscriptionProvider
 * @description
 * A base class for providers that support subscriptions (e.g: Websocket, Smoldot)
 */
export abstract class SubscriptionProvider extends EventEmitter<ProviderEvent> implements JsonRpcProvider {
  protected _status: ConnectionStatus;
  protected _handlers: Record<JsonRpcRequestId, RequestState>;
  protected _subscriptions: Record<string, SubscriptionState>;
  protected _pendingNotifications: Record<string, JsonRpcResponseNotification[]>;
  protected _unsubscribedSubkeys: LRUCache;
  protected _subscribeSubnames: Map<string, Set<string>>;

  protected constructor() {
    super();

    this._status = 'disconnected';
    this._handlers = {};
    this._subscriptions = {};
    this._pendingNotifications = {};
    this._unsubscribedSubkeys = new LRUCache(UNSUBSCRIBED_SUBKEYS_CAPACITY, UNSUBSCRIBED_SUBKEYS_TTL);
    this._subscribeSubnames = new Map();
  }

  connect(): Promise<this> {
    throw new Error('Unimplemented!');
  }

  disconnect(): Promise<void> {
    throw new Error('Unimplemented!');
  }

  protected async doSend(request: JsonRpcRequest) {
    throw new Error('Unimplemented!');
  }

  protected _setStatus(status: ConnectionStatus, ...args: any[]) {
    if (this._status === status) return;

    this._status = status;
    this.emit(status, ...args);
  }

  protected _cleanUp() {
    this._handlers = {};
    this._subscriptions = {};
    this._pendingNotifications = {};
    this._unsubscribedSubkeys.clear();
    this._subscribeSubnames.clear();
    this.clearEvents();
  }

  get status(): ConnectionStatus {
    return this._status;
  }

  protected _onReceiveResponse = (response: string) => {
    const data = JSON.parse(response) as any;

    const isNotification = !data.id && data.method;
    if (isNotification) {
      this._handleNotification(data);
    } else {
      this._handleResponse(data);
    }
  };

  protected _handleResponse(response: JsonRpcResponse) {
    const { id, error, result } = response;
    const handler = this._handlers[id];
    if (!handler) {
      return;
    }

    const { defer, request } = handler;

    if (error) {
      defer.reject(new JsonRpcError(error));
    } else {
      const subnames = this._subscribeSubnames.get(request.method);
      if (subnames && (typeof result === 'string' || typeof result === 'number')) {
        subnames.forEach((subname) => {
          this._unsubscribedSubkeys.delete(`${subname}::${result}`);
        });
      }
      defer.resolve(result);
    }

    delete this._handlers[id];
  }

  _handleNotification(response: JsonRpcResponseNotification) {
    const { method: subname, params } = response;
    const { subscription: subscriptionId, result, error } = params;

    const subkey = `${subname}::${subscriptionId}`;
    const substate = this._subscriptions[subkey];

    // TODO check if there is an handler exists for the subscription
    if (!substate) {
      // Ignore late in-flight notifications for recently unsubscribed subscriptions
      if (this._unsubscribedSubkeys.has(subkey)) {
        return;
      }

      if (!this._pendingNotifications[subkey]) {
        this._pendingNotifications[subkey] = [];
      }

      this._pendingNotifications[subkey].push(response);
      return;
    }

    const { callback } = substate;

    if (error) {
      callback(new JsonRpcError(error), null, substate.subscription);
    } else {
      callback(null, result, substate.subscription);
    }
  }

  async send<T = any>(method: string, params: any[]): Promise<T> {
    const defer = deferred<T>();
    try {
      const request = this.#prepareRequest(method, params);
      this._handlers[request.id] = {
        defer,
        request,
        from: Date.now(),
      };

      await this.doSend(request);
    } catch (e: any) {
      defer.reject(e);
    }

    return defer.promise;
  }

  async subscribe<T = any>(
    input: JsonRpcSubscriptionInput,
    callback: JsonRpcSubscriptionCallback<T>,
  ): Promise<JsonRpcSubscription> {
    const { subname, subscribe, params, unsubscribe } = input;
    let subnames = this._subscribeSubnames.get(subscribe);
    if (!subnames) {
      subnames = new Set();
      this._subscribeSubnames.set(subscribe, subnames);
    }
    subnames.add(subname);

    const subscriptionId = await this.send<string>(subscribe, params);

    const subkey = `${subname}::${subscriptionId}`;
    this._unsubscribedSubkeys.delete(subkey);

    const subscription: JsonRpcSubscription = {
      unsubscribe: async () => {
        if (this._subscriptions[subkey] !== substate) return;

        delete this._subscriptions[subkey];
        delete this._pendingNotifications[subkey];

        // If the connection is already down, the server dropped this subscription with the old
        // connection; avoid recording a stale subkey or queuing a stale unsubscribe onto the next socket
        if (this.status !== 'connected') return;

        this._unsubscribedSubkeys.set(subkey, true);
        await this.send(unsubscribe, [subscriptionId]);
      },
      subscriptionId,
    };

    const substate: SubscriptionState = {
      input,
      callback,
      subscription,
    };

    this._subscriptions[subkey] = substate;

    // Handle pending notifications
    if (this._pendingNotifications[subkey]) {
      const pending = this._pendingNotifications[subkey];
      delete this._pendingNotifications[subkey];

      pending.forEach((notification) => {
        this._handleNotification(notification);
      });
    }

    return subscription;
  }

  #id: JsonRpcRequestId = 0;
  #prepareRequest(method: string, params: any[]): JsonRpcRequest {
    const id = ++this.#id;

    return {
      id,
      jsonrpc: '2.0',
      method,
      params,
    };
  }
}
