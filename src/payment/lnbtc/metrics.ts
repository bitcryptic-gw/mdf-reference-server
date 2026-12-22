/**
 * Mint observability: a five-minute rolling count of what the 402 did.
 *
 * The gap this closes is `mdf-mint-on-intent-phase1-2026-12-14`'s: the
 * server could not say whether `lnbtc` was offered or why it was omitted, so the
 * rate the mint controls exist to bound was unmeasurable from outside. Counts
 * live in five one-minute buckets, so a snapshot is O(5) and memory is bounded
 * no matter how much traffic arrives.
 *
 * Nothing here identifies a caller: no IPs, no payment hashes, no invoice
 * strings. It is a counter set, not a log.
 */

export type MintOmissionReason =
  | "timeout"
  | "capacity"
  | "rate_limited"
  | "degraded"
  | "error"
  | "store_unavailable";

export interface MintSnapshot {
  mints_5m: number;
  mint_timeouts_5m: number;
  omitted_5m: Record<MintOmissionReason, number>;
  /** Echo of the configured ceiling, so /health explains `capacity` at once. */
  max_outstanding: number;
}

const WINDOW_MINUTES = 5;

interface Bucket {
  mints: number;
  timeouts: number;
  omitted: Record<MintOmissionReason, number>;
}

function emptyBucket(): Bucket {
  return {
    mints: 0,
    timeouts: 0,
    omitted: {
      timeout: 0,
      capacity: 0,
      rate_limited: 0,
      degraded: 0,
      error: 0,
      store_unavailable: 0,
    },
  };
}

export class MintMetrics {
  private readonly buckets = new Map<number, Bucket>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  private bucket(atMs = this.now()): Bucket {
    const minute = Math.floor(atMs / 60_000);
    this.prune(minute);
    let bucket = this.buckets.get(minute);
    if (!bucket) {
      bucket = emptyBucket();
      this.buckets.set(minute, bucket);
    }
    return bucket;
  }

  /** Drop minutes that have fallen out of the window. */
  private prune(currentMinute: number): void {
    for (const minute of this.buckets.keys()) {
      if (minute <= currentMinute - WINDOW_MINUTES) this.buckets.delete(minute);
    }
  }

  recordMint(): void {
    this.bucket().mints += 1;
  }

  recordTimeout(): void {
    const bucket = this.bucket();
    bucket.timeouts += 1;
    // A timeout is also an omission, by the reason the client saw.
    bucket.omitted.timeout += 1;
  }

  recordOmission(reason: MintOmissionReason): void {
    this.bucket().omitted[reason] += 1;
  }

  snapshot(maxOutstanding: number): MintSnapshot {
    const minute = Math.floor(this.now() / 60_000);
    this.prune(minute);
    const totals = emptyBucket();
    for (const bucket of this.buckets.values()) {
      totals.mints += bucket.mints;
      totals.timeouts += bucket.timeouts;
      for (const key of Object.keys(totals.omitted) as MintOmissionReason[]) {
        totals.omitted[key] += bucket.omitted[key];
      }
    }
    return {
      mints_5m: totals.mints,
      mint_timeouts_5m: totals.timeouts,
      omitted_5m: totals.omitted,
      max_outstanding: maxOutstanding,
    };
  }
}
