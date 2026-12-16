/**
 * The lnbtc replay store, and the token store that shares it.
 *
 * The scheme requires the consumption record to outlive the invoice:
 *
 *   "The replay entry MUST remain until at least one hour after
 *    `invoice_end + skew`. It MUST NOT be removed while the invoice can still
 *    pass validation."
 *
 * So the TTL is derived per entry, never a constant. With the demo's 300 s offer
 * window and the scheme's 60 s clock-skew allowance, the numbers are:
 *
 *   invoice_end            = creation + 300 s
 *   payable until          = invoice_end + 60 s  = 360 s after creation
 *   replay record retained = 360 s + 3600 s      = 3960 s (66 minutes)
 *
 * A preimage replayed one second inside that window is refused by the store; a
 * second after the record expires, the invoice can no longer pass validation
 * either, so there is no gap in which a replay would be accepted.
 *
 * The key is the scheme's canonical consumption key — `network:payment_hash` —
 * stored literally, and the insert is `SET … NX EX`, which is atomic and fails
 * when the key exists. `NX` is the whole point: a read-then-write would let two
 * concurrent claims both succeed.
 *
 * Failure is closed. An unreachable store returns `unavailable`, and the caller
 * omits the lnbtc rail from the offer (and refuses to settle an accepted proof)
 * rather than serving content on an unverified claim.
 */

import { ValkeyClient, isAuthError, parseResp, type ValkeyOptions } from "./valkey.ts";

/** Clock-skew allowance the scheme defaults to, in seconds. */
export const REPLAY_SKEW_SECONDS = 60;
/** Minimum retention after the invoice stops being payable, in seconds. */
export const REPLAY_RETENTION_AFTER_EXPIRY_SECONDS = 3600;

/**
 * TTL for one replay record, in seconds.
 *
 * `invoiceExpirySeconds` is `maxTimeoutSeconds` (the BOLT11 expiry must equal it),
 * not the remaining lifetime — the record is written at settle time, and this
 * keeps it valid for the whole window in which any invoice of that shape could
 * still be accepted.
 */
export function replayTtlSeconds(
  invoiceExpirySeconds: number,
  skewSeconds: number = REPLAY_SKEW_SECONDS
): number {
  if (!Number.isFinite(invoiceExpirySeconds) || invoiceExpirySeconds <= 0) {
    throw new Error("replay TTL needs a positive invoice expiry");
  }
  if (!Number.isFinite(skewSeconds) || skewSeconds < 0) {
    throw new Error("replay TTL needs a non-negative skew allowance");
  }
  return Math.ceil(invoiceExpirySeconds + skewSeconds + REPLAY_RETENTION_AFTER_EXPIRY_SECONDS);
}

export type ClaimResult = "claimed" | "duplicate" | "unavailable";

/**
 * Store health for `/health`, as the failure *kind*.
 *
 * "auth" exists because the worst outage this store ever had was a credential
 * one: a password-protected Valkey answering NOAUTH looks exactly like an
 * unreachable store from the outside, and reporting it as a generic outage sent
 * the first investigation in the wrong direction.
 */
export type StoreHealth = "ok" | "unreachable" | "auth";

export interface ReplayStore {
  /** Atomically claim `network:payment_hash` for `ttlSeconds`. */
  claim(network: string, paymentHash: string, ttlSeconds: number): Promise<ClaimResult>;
  /** Reachability probe: AUTH plus a cheap command on the authenticated connection. */
  health(): Promise<StoreHealth>;
  close(): void;
}

/** In-memory store for tests and for a single-instance deployment. */
export class MemoryReplayStore implements ReplayStore {
  private readonly keys = new Map<string, number>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async claim(network: string, paymentHash: string, ttlSeconds: number): Promise<ClaimResult> {
    const key = replayKey(network, paymentHash);
    const now = this.now();
    const expiresAt = this.keys.get(key);
    if (expiresAt !== undefined && expiresAt > now) return "duplicate";
    this.keys.set(key, now + ttlSeconds * 1000);
    return "claimed";
  }

  async health(): Promise<StoreHealth> {
    return "ok";
  }

  close(): void {
    this.keys.clear();
  }

  /** Test helper: how many live records exist. */
  size(): number {
    return [...this.keys.values()].filter((exp) => exp > this.now()).length;
  }
}


/** The scheme's canonical consumption key. Never reformat this. */
export function replayKey(network: string, paymentHash: string): string {
  return `${network}:${paymentHash.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Valkey (RESP over a plain socket — no client dependency)
// ---------------------------------------------------------------------------


/**
 * The durable replay store on Valkey.
 *
 * The wire client is shared (`valkey.ts`), so the replay store, the token store
 * and the mint budget authenticate and time out identically. Failure is closed:
 * any error, including a timeout or a NOAUTH, is `unavailable` rather than an
 * assumed success.
 */
export class ValkeyReplayStore implements ReplayStore {
  private readonly client: ValkeyClient;

  constructor(options: ValkeyOptions) {
    this.client = new ValkeyClient(options);
  }

  async claim(network: string, paymentHash: string, ttlSeconds: number): Promise<ClaimResult> {
    const key = replayKey(network, paymentHash);
    // Atomic fail-on-exists with a per-entry expiry.
    const reply = await this.client.run([
      "SET",
      key,
      "1",
      "NX",
      "EX",
      String(Math.max(1, Math.ceil(ttlSeconds))),
    ]);
    if (reply.kind === "nil") return "duplicate";
    if (reply.kind === "simple" && reply.value === "OK") return "claimed";
    return "unavailable";
  }

  /**
   * AUTH + PING on a fresh connection — the same path a claim takes, because a
   * probe that skips AUTH or skips the command can report "ok" while every real
   * write fails.
   */
  async health(): Promise<StoreHealth> {
    return this.client.ping();
  }

  close(): void {
    // Nothing pooled to close.
  }
}

export { parseResp, isAuthError };
export type { ValkeyOptions };
