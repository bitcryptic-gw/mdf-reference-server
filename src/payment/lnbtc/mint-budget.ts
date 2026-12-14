/**
 * The shared mint controls: one global budget and one outstanding-invoice cap,
 * both enforced in Valkey so two instances behind a load balancer add up to one
 * ceiling instead of two.
 *
 * Two counters, two atomic scripts, one rule: **fail closed**. If the store is
 * unreachable or a script errors, the caller omits the `lnbtc` rail. That is the
 * same posture the replay store takes, and for the same reason — an unverifiable
 * budget is not a budget, and minting into an unknown ceiling is how one noisy
 * caller exhausts the receiver node.
 *
 * The per-client bucket stays in memory (`rate-limit.ts`). It is a DoS guard
 * keyed on the client's address, so sharing it would let one caller's burst
 * suppress everyone else's minting, which is the failure it exists to prevent.
 *
 * Both scripts return an integer, never an array: the RESP parser in `valkey.ts`
 * stays scalar, so a protocol surprise fails loudly instead of being misread.
 */

import type { StoreHealth } from "./replay-store.ts";
import { ValkeyClient } from "./valkey.ts";

export type BudgetTake = "ok" | "limited" | "unavailable";
export type ReserveResult = "ok" | "capacity" | "unavailable";

export interface MintBudget {
  /** Take one token from the shared global bucket. */
  takeGlobal(): Promise<BudgetTake>;
  /**
   * Reserve one outstanding-invoice slot for `handle` until `expiresAtMs`.
   * Expired slots are pruned on every reserve, so a crashed reservation cannot
   * hold a slot past the invoice's own lifetime.
   */
  reserve(handle: string, expiresAtMs: number): Promise<ReserveResult>;
  /** Re-key a reservation to its payment hash once the mint succeeded. */
  adopt(handle: string, paymentHash: string): Promise<void>;
  /** Release a slot by handle or payment hash. Never throws. */
  release(member: string): Promise<void>;
  /** Live count, for `/health`; null when the store cannot answer. */
  outstanding(): Promise<number | null>;
  health(): Promise<StoreHealth>;
  close(): void;
}

export interface MintBudgetOptions {
  capacity: number;
  perMinute: number;
  maxOutstanding: number;
  /** Clock seam for tests. */
  now?: () => number;
}

/** Key names, `mdf:`-namespaced like the replay and token stores. */
export const MINT_BUDGET_KEY = "mdf:lnbtc:mint_budget";
export const MINT_OUTSTANDING_KEY = "mdf:lnbtc:outstanding";

/**
 * Token bucket, refilled continuously, in one round trip.
 *
 * ARGV: capacity, perMinute, now(ms), ttl(ms).
 * Returns 1 when a token was taken, 0 when the bucket is empty.
 */
const TAKE_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local perMinute = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end
-- A clock that moved backwards must not mint tokens, and must not stay stuck in
-- the future: treat it as "no time passed".
if now < ts then ts = now end
tokens = math.min(capacity, tokens + (now - ts) * perMinute / 60000)
local took = 0
if tokens >= 1 then
  tokens = tokens - 1
  took = 1
end
redis.call('HSET', key, 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', key, ttl)
return took
`;

/**
 * Outstanding-invoice cap, pruned by score on every attempt.
 *
 * ARGV: cap, now(ms), member, expiresAt(ms), ttl(ms).
 * Returns 1 when the slot was taken, 0 at the cap.
 */
const RESERVE_SCRIPT = `
local key = KEYS[1]
local cap = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local count = redis.call('ZCARD', key)
if count >= cap then
  return 0
end
redis.call('ZADD', key, ARGV[4], ARGV[3])
redis.call('PEXPIRE', key, ARGV[5])
return 1
`;

/**
 * Rename a reservation from its placeholder to its payment hash, keeping the
 * same expiry score. Returns 1 when the placeholder was there.
 */
const ADOPT_SCRIPT = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score then
  return 0
end
redis.call('ZADD', KEYS[1], score, ARGV[2])
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
`;

export class ValkeyMintBudget implements MintBudget {
  private readonly client: ValkeyClient;
  private readonly options: Required<MintBudgetOptions>;

  constructor(client: ValkeyClient, options: MintBudgetOptions) {
    this.client = client;
    this.options = { now: Date.now, ...options };
  }

  async takeGlobal(): Promise<BudgetTake> {
    // The bucket's own TTL: long enough that an idle store keeps its state,
    // short enough that a stale bucket from a previous deployment disappears.
    const ttl = Math.max(60_000, Math.ceil((this.options.capacity / this.options.perMinute) * 60_000 * 2));
    const reply = await this.client.run([
      "EVAL",
      TAKE_SCRIPT,
      "1",
      MINT_BUDGET_KEY,
      String(this.options.capacity),
      String(this.options.perMinute),
      String(this.options.now()),
      String(ttl),
    ]);
    if (reply.kind !== "integer") return "unavailable";
    return reply.value === "1" ? "ok" : "limited";
  }

  async reserve(handle: string, expiresAtMs: number): Promise<ReserveResult> {
    const ttl = Math.max(60_000, Math.ceil((expiresAtMs - this.options.now()) * 2));
    const reply = await this.client.run([
      "EVAL",
      RESERVE_SCRIPT,
      "1",
      MINT_OUTSTANDING_KEY,
      String(this.options.maxOutstanding),
      String(this.options.now()),
      handle,
      String(expiresAtMs),
      String(ttl),
    ]);
    if (reply.kind !== "integer") return "unavailable";
    return reply.value === "1" ? "ok" : "capacity";
  }

  async adopt(handle: string, paymentHash: string): Promise<void> {
    await this.client.run(["EVAL", ADOPT_SCRIPT, "1", MINT_OUTSTANDING_KEY, handle, paymentHash]);
  }

  async release(member: string): Promise<void> {
    await this.client.run(["ZREM", MINT_OUTSTANDING_KEY, member]);
  }

  async outstanding(): Promise<number | null> {
    const reply = await this.client.run([
      "ZCOUNT",
      MINT_OUTSTANDING_KEY,
      String(this.options.now()),
      "+inf",
    ]);
    if (reply.kind !== "integer") return null;
    const count = Number(reply.value);
    return Number.isFinite(count) ? count : null;
  }

  async health(): Promise<StoreHealth> {
    return this.client.ping();
  }

  close(): void {
    // Nothing pooled to close.
  }
}

/**
 * The same contract for a single instance, or for tests: no Valkey, no sharing.
 * The loader only uses this when the deployment has no store at all (lightning
 * disabled, or `token_store: memory`), and logs that the ceiling is per process.
 */
export class MemoryMintBudget implements MintBudget {
  private tokens: number;
  private lastRefillMs: number;
  private readonly options: Required<MintBudgetOptions>;
  private outstandingSlots = new Map<string, number>();

  constructor(options: MintBudgetOptions) {
    this.options = { now: Date.now, ...options };
    this.tokens = options.capacity;
    this.lastRefillMs = this.options.now();
  }

  async takeGlobal(): Promise<BudgetTake> {
    const now = this.options.now();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    this.tokens = Math.min(
      this.options.capacity,
      this.tokens + (elapsed * this.options.perMinute) / 60_000
    );
    this.lastRefillMs = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return "ok";
    }
    return "limited";
  }

  async reserve(handle: string, expiresAtMs: number): Promise<ReserveResult> {
    const now = this.options.now();
    for (const [member, expiry] of this.outstandingSlots) {
      if (expiry <= now) this.outstandingSlots.delete(member);
    }
    if (this.outstandingSlots.size >= this.options.maxOutstanding) return "capacity";
    this.outstandingSlots.set(handle, expiresAtMs);
    return "ok";
  }

  async adopt(handle: string, paymentHash: string): Promise<void> {
    const expiry = this.outstandingSlots.get(handle);
    if (expiry === undefined) return;
    this.outstandingSlots.delete(handle);
    this.outstandingSlots.set(paymentHash, expiry);
  }

  async release(member: string): Promise<void> {
    this.outstandingSlots.delete(member);
  }

  async outstanding(): Promise<number | null> {
    const now = this.options.now();
    for (const [member, expiry] of this.outstandingSlots) {
      if (expiry <= now) this.outstandingSlots.delete(member);
    }
    return this.outstandingSlots.size;
  }

  async health(): Promise<StoreHealth> {
    return "ok";
  }

  close(): void {
    this.outstandingSlots.clear();
  }
}
