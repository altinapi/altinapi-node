/**
 * altinapi - Official Node.js / TypeScript SDK
 * Real-time Turkish gold, silver, platinum and FX prices.
 *
 * @packageDocumentation
 */

import { io, type Socket } from 'socket.io-client';

// ============ Types ============

/** Symbol categories used by altinapi. */
export type Category =
  | 'DOVIZ'
  | 'MADEN'
  | 'PARITE'
  | 'GRAM ALTIN'
  | 'SARRAFIYE';

/** Single price entry. */
export interface Price {
  /** Symbol identifier (e.g. "USDTRY", "ALTIN", "CEYREK_YENI") */
  symbol: string;
  /** Category of the symbol */
  category: Category;
  /** Buy price */
  bid: number;
  /** Sell price */
  ask: number;
  /** Unix timestamp in milliseconds */
  timestamp: number;
}

/** Response shape for /prices and /prices/category endpoints. */
export interface PricesResponse {
  data: Price[];
  /** ISO 8601 timestamp of last update */
  updatedAt: string;
  /** True if source connection is stale and data may be outdated */
  stale: boolean;
}

/** Constructor options for AltinapiClient. */
export interface AltinapiOptions {
  /** Your API key from https://altinapi.com/dashboard */
  apiKey: string;
  /** Override REST base URL (default: https://altinapi.com/api/v1) */
  baseUrl?: string;
  /** Override WebSocket URL (default: https://altinapi.com) */
  socketUrl?: string;
  /** REST request timeout in milliseconds (default: 10000) */
  timeout?: number;
}

/** WebSocket event names emitted by the server. */
export type ServerEvent =
  | 'prices:snapshot'
  | 'prices:update'
  | 'data:stale'
  | 'data:live'
  | 'connect'
  | 'disconnect'
  | 'connect_error';

// ============ Error Class ============

/** Error thrown by altinapi SDK. */
export class AltinapiError extends Error {
  public readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'AltinapiError';
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, AltinapiError.prototype);
  }
}

// ============ Client ============

/**
 * Main client for accessing altinapi data via REST and WebSocket.
 *
 * @example REST
 * ```ts
 * const client = new AltinapiClient({ apiKey: 'hapi_xxx' });
 * const all = await client.getAllPrices();
 * ```
 *
 * @example WebSocket
 * ```ts
 * const client = new AltinapiClient({ apiKey: 'hapi_xxx' });
 * client.connect();
 * client.on('prices:update', (prices) => console.log(prices));
 * ```
 */
export class AltinapiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly socketUrl: string;
  private readonly timeout: number;
  private socket: Socket | null = null;

  constructor(options: AltinapiOptions) {
    if (!options || !options.apiKey) {
      throw new AltinapiError('apiKey is required');
    }
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl ?? 'https://altinapi.com/api/v1';
    this.socketUrl = options.socketUrl ?? 'https://altinapi.com';
    this.timeout = options.timeout ?? 10000;
  }

  // -------- REST methods --------

  /**
   * Fetch all 66 symbols across all categories.
   */
  async getAllPrices(): Promise<PricesResponse> {
    return this.request<PricesResponse>('/prices');
  }

  /**
   * Fetch prices filtered by category.
   * @param category One of: DOVIZ, MADEN, PARITE, GRAM ALTIN, SARRAFIYE
   */
  async getPricesByCategory(category: Category): Promise<PricesResponse> {
    return this.request<PricesResponse>(
      `/prices/category/${encodeURIComponent(category)}`
    );
  }

  /**
   * Fetch price for a single symbol.
   * @param symbol Symbol code (case-insensitive), e.g. "USDTRY", "ALTIN"
   */
  async getPrice(symbol: string): Promise<Price> {
    return this.request<Price>(`/prices/${encodeURIComponent(symbol)}`);
  }

  private async request<T>(path: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        headers: {
          'X-API-Key': this.apiKey,
          Accept: 'application/json',
          'User-Agent': 'altinapi-node/0.1.0',
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        let msg = `Request failed with status ${res.status}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) msg = body.error;
        } catch {
          // ignore JSON parse error
        }
        throw new AltinapiError(msg, res.status);
      }

      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof AltinapiError) throw err;
      if ((err as Error).name === 'AbortError') {
        throw new AltinapiError(`Request timed out after ${this.timeout}ms`);
      }
      throw new AltinapiError(
        `Network error: ${(err as Error).message}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // -------- WebSocket methods --------

  /**
   * Open a Socket.io connection to receive real-time price updates.
   * Returns the underlying Socket instance for advanced use.
   */
  connect(): Socket {
    if (this.socket?.connected) return this.socket;

    this.socket = io(this.socketUrl, {
      auth: { api_key: this.apiKey },
      transports: ['websocket'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    return this.socket;
  }

  /**
   * Close the WebSocket connection.
   */
  disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  /**
   * Subscribe to specific symbols or categories.
   * If never called, you receive all updates after the initial snapshot.
   */
  subscribe(symbols: string[]): void {
    this.ensureSocket();
    this.socket!.emit('subscribe', symbols);
  }

  /**
   * Unsubscribe from previously subscribed symbols or categories.
   */
  unsubscribe(symbols: string[]): void {
    this.ensureSocket();
    this.socket!.emit('unsubscribe', symbols);
  }

  /**
   * Listen for server events.
   *
   * Events:
   * - `prices:snapshot` — full snapshot on connect (Price[])
   * - `prices:update` — incremental updates (Price[])
   * - `data:stale` — source connection lost
   * - `data:live` — source connection restored
   * - `connect` / `disconnect` / `connect_error`
   */
  on(
    event: 'prices:snapshot' | 'prices:update',
    handler: (prices: Price[]) => void
  ): this;
  on(event: 'data:stale' | 'data:live', handler: () => void): this;
  on(event: 'connect' | 'disconnect', handler: () => void): this;
  on(event: 'connect_error', handler: (err: Error) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: ServerEvent, handler: (...args: any[]) => void): this {
    this.ensureSocket();

    // Sunucu prices:snapshot / prices:update için iki farklı yapı gönderebilir:
    //   1. Array<Price>                                  (eski API)
    //   2. { data: Array<Price>, updatedAt, stale }      (yeni API)
    // SDK kullanıcısı her zaman Price[] alsın diye burada normalize ediyoruz.
    if (event === 'prices:snapshot' || event === 'prices:update') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this.socket!.on(event, (data: any) => {
        const prices: Price[] = Array.isArray(data)
          ? data
          : data && typeof data === 'object' && Array.isArray(data.data)
            ? data.data
            : [];
        handler(prices);
      });
    } else {
      this.socket!.on(event, handler);
    }

    return this;
  }

  /**
   * Remove a previously registered listener.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(event: ServerEvent, handler?: (...args: any[]) => void): this {
    if (this.socket) this.socket.off(event, handler);
    return this;
  }

  /**
   * Whether WebSocket is currently connected.
   */
  isConnected(): boolean {
    return this.socket?.connected === true;
  }

  private ensureSocket(): void {
    if (!this.socket) {
      throw new AltinapiError(
        'WebSocket not initialized. Call connect() before subscribe/on.'
      );
    }
  }
}

export default AltinapiClient;
