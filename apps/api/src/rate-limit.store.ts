import { Logger } from "@nestjs/common";

/**
 * Fixed-window counters for the API rate limiter.
 *
 * The in-process store keeps the single-replica behaviour identical to before.
 * The Redis store makes the limit shared across replicas, which is required
 * once the API runs with more than one pod: without it each replica enforces
 * its own quota and the effective limit multiplies by the replica count.
 *
 * Both stores are fixed-window. Redis increments and sets the expiry in one
 * atomic script so two concurrent requests cannot both observe "count === 1"
 * and leave a key without a TTL.
 */

export interface RateLimitDecision {
  count: number;
  /** Epoch milliseconds at which the current window ends. */
  resetAt: number;
}

export interface RateLimitStore {
  /** Records one request for `key` and returns the running window state. */
  hit(key: string, windowMs: number): Promise<RateLimitDecision>;
  /** Clears a counter, e.g. after a successful login. */
  reset(key: string): Promise<void>;
  /** Releases resources; safe to call more than once. */
  close?(): Promise<void>;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxKeys: number;

  constructor(maxKeys = 100_000) {
    this.maxKeys = maxKeys;
  }

  async hit(key: string, windowMs: number): Promise<RateLimitDecision> {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + windowMs };
      this.buckets.set(key, fresh);
      if (this.buckets.size >= this.maxKeys) this.sweep(now);
      return { ...fresh };
    }
    bucket.count += 1;
    // Return a snapshot: the stored bucket keeps mutating on later requests.
    return { count: bucket.count, resetAt: bucket.resetAt };
  }

  /** Drops expired windows once the map grows large. */
  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  async reset(key: string): Promise<void> {
    this.buckets.delete(key);
  }

  size(): number {
    return this.buckets.size;
  }
}

/** Minimal slice of node-redis used here, so tests can inject a fake. */
export interface RedisLike {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  ping?(): Promise<unknown>;
  del?(key: string): Promise<unknown>;
  connect?(): Promise<unknown>;
  quit?(): Promise<unknown>;
  /** Forcefully closes the socket; also aborts an in-flight reconnect. */
  disconnect?(): Promise<unknown>;
  isOpen?: boolean;
  /** True only when the socket is connected and ready to run commands. */
  isReady?: boolean;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * Closes a client that may be queued behind a dead socket. A graceful `QUIT`
 * can wait for a reconnect that never happens, so the socket is dropped first.
 */
export async function closeRedisClient(client: RedisLike): Promise<void> {
  try {
    await client.disconnect?.();
  } catch {
    // Already closed.
  }
  try {
    await client.quit?.();
  } catch {
    // QUIT on a closed client rejects; the socket is already gone.
  }
}

const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

const PREFIX = "wpay:ratelimit:";
/** How long to keep serving from memory after a Redis failure before retrying. */
const RETRY_AFTER_MS = 30_000;
/**
 * Upper bound on one connect attempt. node-redis retries indefinitely by
 * default, so without this a Redis outage would hang every rate-limited request
 * instead of degrading to the in-process fallback.
 */
const CONNECT_TIMEOUT_MS = 1_000;

export class RedisRateLimitStore implements RateLimitStore {
  private readonly logger = new Logger("rate-limit");
  private readonly fallback = new MemoryRateLimitStore();
  private ready: Promise<void> | null = null;
  private degradedUntil = 0;

  constructor(
    private readonly client: RedisLike,
    private readonly onDegrade?: (reason: string) => void,
  ) {
    this.client.on?.("error", (error) => {
      this.degrade(error instanceof Error ? error.message : String(error));
    });
  }

  async hit(key: string, windowMs: number): Promise<RateLimitDecision> {
    if (Date.now() < this.degradedUntil) {
      return this.fallback.hit(key, windowMs);
    }
    try {
      await this.ensureConnected();
      const result = await this.client.eval(SCRIPT, {
        keys: [`${PREFIX}${key}`],
        arguments: [String(windowMs)],
      });
      const [count, ttl] = result as [number | string, number | string];
      const usedTtl = Number(ttl);
      return {
        count: Number(count),
        resetAt: Date.now() + (Number.isFinite(usedTtl) && usedTtl > 0 ? usedTtl : windowMs),
      };
    } catch (error) {
      this.degrade(error instanceof Error ? error.message : String(error));
      return this.fallback.hit(key, windowMs);
    }
  }

  async reset(key: string): Promise<void> {
    if (Date.now() >= this.degradedUntil) {
      try {
        await this.ensureConnected();
        await this.client.del?.(`${PREFIX}${key}`);
      } catch {
        // A missed reset only delays the next clean window; the fallback below
        // still clears any locally tracked state.
      }
    }
    await this.fallback.reset(key);
  }

  /**
   * node-redis reports `isOpen` while the socket is still connecting or
   * reconnecting, and queues commands until it is ready. Treat only `isReady`
   * as usable and bound each attempt, so an unreachable Redis degrades instead
   * of hanging every rate-limited request.
   */
  private async ensureConnected(): Promise<void> {
    if (this.isReady()) return;
    this.ready ??= (async () => {
      await this.client.connect?.();
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("redis connect timed out")), CONNECT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      // Forget the attempt so a later request can retry the connection.
      if (!this.isReady()) this.ready = null;
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!this.isReady()) this.ready = null;
  }

  /**
   * Read through a method so TypeScript cannot carry an earlier narrowing of
   * `client.isReady` across the await points above.
   */
  private isReady(): boolean {
    return this.client.isReady === true;
  }

  private degrade(reason: string): void {
    const alreadyDegraded = Date.now() < this.degradedUntil;
    this.degradedUntil = Date.now() + RETRY_AFTER_MS;
    // node-redis emits an error per reconnect attempt; log once per outage.
    if (alreadyDegraded) return;
    this.logger.warn(`redis rate-limit store unavailable, using in-process fallback: ${reason}`);
    this.onDegrade?.(reason);
  }

  async close(): Promise<void> {
    await closeRedisClient(this.client);
  }
}

/**
 * Creates a lazily-connected node-redis client. `createClient` does not open a
 * socket until `connect()` is called, so constructing the guard costs nothing
 * when Redis is configured but temporarily unreachable.
 */
export function createRedisClient(url: string): RedisLike {
  // Required lazily: the driver is only loaded when REDIS_URL is set.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createClient } = require("redis") as {
    createClient: (options: { url: string; disableOfflineQueue: boolean }) => RedisLike;
  };
  // Without this, commands issued while the socket is reconnecting queue until
  // it returns, which would block requests during a Redis outage.
  const client = createClient({ url, disableOfflineQueue: true });
  // node-redis emits connection errors; a listener keeps an outage from
  // surfacing as an uncaught exception. The rate-limit store adds its own.
  client.on?.("error", () => undefined);
  return client;
}

/** True when the process is configured to share limits through Redis. */
export function redisUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.REDIS_URL?.trim();
  return url ? url : undefined;
}

/**
 * One-shot connectivity probe for readiness checks. It opens its own short-
 * lived connection so a failed probe cannot disturb the rate-limit store.
 */
export async function probeRedis(
  url: string,
  timeoutMs = 2_000,
): Promise<"up" | "down"> {
  const client = createRedisClient(url);
  const withTimeout = <T>(promise: Promise<T>): Promise<T> => {
    // Keep a late rejection after a timeout from becoming unhandled.
    void promise.catch(() => undefined);
    return Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error("redis probe timeout")), timeoutMs),
      ),
    ]);
  };
  try {
    await withTimeout(Promise.resolve(client.connect?.()));
    if (!client.ping) return "up";
    const reply = await withTimeout(client.ping());
    return String(reply).toUpperCase() === "PONG" ? "up" : "down";
  } catch {
    return "down";
  } finally {
    await closeRedisClient(client);
  }
}
