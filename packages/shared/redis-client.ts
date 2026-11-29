// ============================================================================
// UPSTASH REDIS REST CLIENT — Ephemeral Tier Sidecar (Zero Dependencies)
// ============================================================================
//
// INVARIANT (MASTER_PROMPT.md & SSOT.md):
//   - Redis BUKAN Operational SSOT (PostgreSQL adalah SSOT).
//   - Client ini 100% FAULT-ISOLATED: Jika env var tidak ada atau network error,
//     semua method mengembalikan fallback safe result (null/false/0) tanpa crash.
//   - Memakai native global fetch (Node 18+ & Vercel Edge compatible).
// ============================================================================

import { getAppEnvironment } from './env-config';

export interface RedisClientConfig {
  restUrl?: string;
  restToken?: string;
}

export class UpstashRedisClient {
  private configUrl?: string;
  private configToken?: string;

  constructor(config?: RedisClientConfig) {
    this.configUrl = config?.restUrl;
    this.configToken = config?.restToken;
  }

  get restUrl(): string {
    if (this.configUrl) return this.configUrl;
    const env = getAppEnvironment();
    const rawNodeEnv = process.env.NODE_ENV;
    const nodeEnv = typeof rawNodeEnv === 'string' ? rawNodeEnv.trim().toLowerCase() : undefined;

    if (env === 'production') {
      if (nodeEnv !== 'production') {
        return ''; // Non-production runtime cannot select production Redis
      }
      return process.env.UPSTASH_REDIS_REST_URL?.trim() || '';
    }

    if (env === 'testnet') {
      return process.env.UPSTASH_REDIS_REST_URL_TESTNET?.trim() || '';
    }

    if (env === 'development') {
      const devUrl =
        process.env.UPSTASH_REDIS_REST_URL_DEV?.trim() ||
        process.env.UPSTASH_REDIS_REST_URL_TESTNET?.trim();
      return devUrl || '';
    }

    if (env === 'test') {
      const testUrl =
        process.env.UPSTASH_REDIS_REST_URL_TEST?.trim() ||
        process.env.UPSTASH_REDIS_REST_URL_TESTNET?.trim();
      return testUrl || '';
    }

    return '';
  }

  get restToken(): string {
    if (this.configToken) return this.configToken;
    const env = getAppEnvironment();
    const rawNodeEnv = process.env.NODE_ENV;
    const nodeEnv = typeof rawNodeEnv === 'string' ? rawNodeEnv.trim().toLowerCase() : undefined;

    if (env === 'production') {
      if (nodeEnv !== 'production') {
        return ''; // Non-production runtime cannot select production Redis
      }
      return process.env.UPSTASH_REDIS_REST_TOKEN?.trim() || '';
    }

    if (env === 'testnet') {
      return process.env.UPSTASH_REDIS_REST_TOKEN_TESTNET?.trim() || '';
    }

    if (env === 'development') {
      const devToken =
        process.env.UPSTASH_REDIS_REST_TOKEN_DEV?.trim() ||
        process.env.UPSTASH_REDIS_REST_TOKEN_TESTNET?.trim();
      return devToken || '';
    }

    if (env === 'test') {
      const testToken =
        process.env.UPSTASH_REDIS_REST_TOKEN_TEST?.trim() ||
        process.env.UPSTASH_REDIS_REST_TOKEN_TESTNET?.trim();
      return testToken || '';
    }

    return '';
  }

  /**
   * Cek apakah credentials Upstash Redis REST terpasang.
   */
  isConfigured(): boolean {
    return Boolean(this.restUrl && this.restToken);
  }

  /**
   * Safe HTTP POST helper ke Upstash REST endpoint.
   */
  private async executeCommand<T>(command: string[]): Promise<T | null> {
    if (!this.isConfigured()) {
      return null;
    }

    try {
      const res = await fetch(`${this.restUrl}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.restToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(command),
        signal: AbortSignal.timeout(2000),
      });

      if (!res.ok) {
        console.warn(`[Upstash Redis] Command [${command[0]}] returned status ${res.status}`);
        return null;
      }

      const json = (await res.json()) as { result?: T; error?: string };
      if (json.error) {
        console.warn(`[Upstash Redis] Command [${command[0]}] error:`, json.error);
        return null;
      }

      return json.result !== undefined ? json.result : null;
    } catch (err) {
      console.warn(`[Upstash Redis] Network/Client error:`, (err as Error).message);
      return null;
    }
  }

  /**
   * GET key value dari Redis cache.
   */
  async get<T = string>(key: string): Promise<T | null> {
    const res = await this.executeCommand<T>(['GET', key]);
    return res;
  }

  /**
   * GETDEL — atomically GET a key and DELETE it in a single command.
   * Use for one-time-consume semantics (e.g., SIWE nonce replay prevention).
   * Returns the previous value, or null if key did not exist.
   */
  async getdel<T = string>(key: string): Promise<T | null> {
    return this.executeCommand<T>(['GETDEL', key]);
  }

  /**
   * SET key value di Redis dengan optional TTL (dalam detik).
   */
  async set(key: string, value: string | number | object, ttlSeconds?: number): Promise<boolean> {
    const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const cmd = ttlSeconds && ttlSeconds > 0
      ? ['SET', key, strVal, 'EX', String(ttlSeconds)]
      : ['SET', key, strVal];
    
    const res = await this.executeCommand<string>(cmd);
    return res === 'OK';
  }

  /**
   * SET key value NX EX ttlSeconds — atomic "set if not exists" with TTL.
   * Returns true if the key was SET (did not previously exist).
   * Returns false if the key already existed (key NOT overwritten).
   *
   * Use for single-use nonce issuance: guarantees only one winner across
   * multiple concurrent serverless instances. Safe to call in any environment;
   * returns false (fail-closed) if Redis is unconfigured or unreachable.
   */
  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.executeCommand<string>(['SET', key, value, 'NX', 'EX', String(ttlSeconds)]);
    // Redis returns "OK" on success, null if key already existed
    return res === 'OK';
  }

  /**
   * INCR counter key untuk sliding-window rate limiting.
   */
  async incr(key: string): Promise<number | null> {
    return this.executeCommand<number>(['INCR', key]);
  }

  /**
   * PUBLISH event message ke Pub/Sub channel.
   */
  async publish(channel: string, message: string): Promise<number> {
    const res = await this.executeCommand<number>(['PUBLISH', channel, message]);
    return res ?? 0;
  }

  /**
   * EXPIRE key ttlSeconds — set a key's TTL.
   * Returns true if the TTL was set, false if key does not exist or Redis is unavailable.
   * Use after INCR to start a rate-limit window that auto-expires.
   */
  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.executeCommand<number>(['EXPIRE', key, String(ttlSeconds)]);
    return (res ?? 0) === 1;
  }

  /**
   * DELETE key dari Redis.
   */
  async del(key: string): Promise<boolean> {
    const res = await this.executeCommand<number>(['DEL', key]);
    return (res ?? 0) > 0;
  }
}

// Singleton export
export const upstashRedis = new UpstashRedisClient();
