/**
 * The shared mint controls: one global budget and one outstanding-invoice cap,
 * both enforced in Valkey so two instances behind a load balancer add up to one
 * ceiling instead of two.
 *
 * 0.3.2 combines what 0.3.1 did in two serial round trips (`takeGlobal` then
 * `reserve`) into one atomic `gate` script over both keys. The pooled client
 * (`pooled-valkey.ts`) keeps the socket open, so the unpaid hot path pays one
 * EVAL RTT and no connect/AUTH.
 *
 * One rule: **fail closed**. If the store is unreachable or a script errors,
 * the caller omits the `lnbtc` rail. That is the same posture the replay store
 * takes, and for the same reason — an unverifiable budget is not a budget, and
 * minting into an unknown ceiling is how one noisy caller exhausts the receiver
 * node.
 *
 * The per-client bucket stays in memory (`rate-limit.ts`). It is a DoS guard
 * keyed on the client's address, so sharing it would let one caller's burst
 * suppress everyone else's minting, which is the failure it exists to prevent.
 *
 * Every script returns an integer, never an array: the RESP parser in
 * `valkey.ts` stays scalar, so a protocol surprise fails loudly instead of being
 * misread.
 */

import type { StoreHealth } from "./replay-store.ts";
import type { ValkeyCommandClient } from "./valkey.ts";

export type GateResult = "ok" | "limited" | "capacity" | "unavailable";

export interface MintBudget {
  /**
   * One atomic round trip: refill the shared global bucket; refuse `limited`
   * when it is empty; prune and check the outstanding cap and refuse `capacity`
   * when full (without consuming a token); otherwise consume one token,
   * reserve `handle` until `expiresAtMs` and return `ok`.
   */
  gate(handle: string, expiresAtMs: number): Promise<GateResult>;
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
 * The combined mint gate: one EVAL over both keys, preserving the 0.3.1 key
 * names, HASH fields (`tokens`/`ts`), ZSET members/scores and TTL arithmetic so
 * a mixed 0.3.1/0.3.2 deploy shares one ceiling correctly.
 *
 * KEYS[1] = mint budget hash, KEYS[2] = outstanding sorted set.
 * ARGV: capacity, perMinute, now(ms), budget ttl(ms), cap, member,
 *       expiresAt(ms), outstanding ttl(ms).
 * Returns 1 = ok, 0 = limited (bucket empty), 2 = capacity (ZSET full).
 *
 * The 0.3.1 pair spent a token before the cap check and could not refund it;
 * this script checks the cap before consuming, so a capacity refusal leaves the
 * bucket untouched.
 */
export const GATE_SCRIPT = `
local budgetKey = KEYS[1]
local outstandingKey = KEYS[2]
local capacity = tonumber(ARGV[1])
local perMinute = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local budgetTtl = tonumber(ARGV[4])
local cap = tonumber(ARGV[5])
local member = ARGV[6]
local expiresAt = tonumber(ARGV[7])
local outstandingTtl = tonumber(ARGV[8])

local data = redis.call('HMGET', budgetKey, 'tokens', 'ts')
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

if tokens < 1 then
  redis.call('HSET', budgetKey, 'tokens', tokens, 'ts', now)
  redis.call('PEXPIRE', budgetKey, budgetTtl)
  return 0
end

redis.call('ZREMRANGEBYSCORE', outstandingKey, '-inf', now)
local count = redis.call('ZCARD', outstandingKey)
if count >= cap then
  redis.call('HSET', budgetKey, 'tokens', tokens, 'ts', now)
  redis.call('PEXPIRE', budgetKey, budgetTtl)
  return 2
end

tokens = tokens - 1
redis.call('HSET', budgetKey, 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', budgetKey, budgetTtl)
redis.call('ZADD', outstandingKey, expiresAt, member)
redis.call('PEXPIRE', outstandingKey, outstandingTtl)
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
  private readonly client: ValkeyCommandClient;
  private readonly options: Required<MintBudgetOptions>;

  constructor(client: ValkeyCommandClient, options: MintBudgetOptions) {
    this.client = client;
    this.options = { now: Date.now, ...options };
  }

  async gate(handle: string, expiresAtMs: number): Promise<GateResult> {
    const now = this.options.now();
    // The bucket's own TTL: long enough that an idle store keeps its state,
    // short enough that a stale bucket from a previous deployment disappears.
    const budgetTtl = Math.max(
      60_000,
      Math.ceil((this.options.capacity / this.options.perMinute) * 60_000 * 2)
    );
    const outstandingTtl = Math.max(60_000, Math.ceil((expiresAtMs - now) * 2));
    const reply = await this.client.run([
      "EVAL",
      GATE_SCRIPT,
      "2",
      MINT_BUDGET_KEY,
      MINT_OUTSTANDING_KEY,
      String(this.options.capacity),
      String(this.options.perMinute),
      String(now),
      String(budgetTtl),
      String(this.options.maxOutstanding),
      handle,
      String(expiresAtMs),
      String(outstandingTtl),
    ]);
    if (reply.kind !== "integer") return "unavailable";
    if (reply.value === "1") return "ok";
    if (reply.value === "0") return "limited";
    if (reply.value === "2") return "capacity";
    return "unavailable";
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
    this.client.close?.();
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

  async gate(handle: string, expiresAtMs: number): Promise<GateResult> {
    const now = this.options.now();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    this.tokens = Math.min(
      this.options.capacity,
      this.tokens + (elapsed * this.options.perMinute) / 60_000
    );
    this.lastRefillMs = now;
    if (this.tokens < 1) return "limited";

    for (const [member, expiry] of this.outstandingSlots) {
      if (expiry <= now) this.outstandingSlots.delete(member);
    }
    if (this.outstandingSlots.size >= this.options.maxOutstanding) return "capacity";

    this.tokens -= 1;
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
