/**
 * What a 402 actually offers.
 *
 * One function decides it, so the rules that are easy to get subtly wrong live
 * in one place and are testable without a server:
 *
 *   - every configured rail for the path appears in `accepts[]`, in config order;
 *   - a **degraded** rail is omitted and the others are unaffected (item 3). For
 *     lnbtc that means: gate closed, mint budget exhausted, or a mint failure;
 *   - eip155 rails do not consult the wallet at all, and lnbtc does not consult
 *     the facilitator — the two dependencies fail independently;
 *   - if nothing can be offered, that is `unavailable` and the caller answers
 *     503 with `Retry-After` rather than a 402 with an empty `accepts[]`;
 *   - the lnbtc invoice commits to the request binding for *this* request, and a
 *     mint that fails is downgraded to "rail omitted", never to a requirement
 *     with a stale or fabricated invoice.
 */

import type { PaymentRequirement, PriceEntryConfig, RequirementContext } from "./rails.ts";
import { buildEip155Requirement, buildLnbtcRequirement, isLnbtcNetwork } from "./rails.ts";
import { computeRequestHash, type BindingInput } from "./lnbtc/binding.ts";
import { decodeBolt11 } from "./lnbtc/bolt11.ts";
import type { ClientMintLimiter } from "./rate-limit.ts";
import type { MintBudget } from "./lnbtc/mint-budget.ts";
import { randomBytes } from "node:crypto";
import type { LnbtcGate } from "./lnbtc/availability.ts";
import type { MintMetrics } from "./lnbtc/metrics.ts";
import { NwcError } from "./lnbtc/nwc.ts";
import { within } from "./deadline.ts";

/** Same default as `lightning.nwc.mint_timeout_ms`. */
const DEFAULT_MINT_TIMEOUT_MS = 2000;

export type OmitReason =
  | "lnbtc_disabled"
  | "lnbtc_degraded"
  | "mint_breaker_open"
  | "mint_rate_limited"
  | "mint_capacity"
  | "mint_budget_unavailable"
  | "mint_timeout"
  | "mint_failed"
  | "invalid_rail";

/** How the lnbtc rail behaved on this request, for the attempt log. */
export type LnbtcAttemptOutcome =
  | "offered"
  | "omitted_timeout"
  | "omitted_capacity"
  | "omitted_rate_limited"
  | "omitted_degraded"
  | "omitted_error";

export interface Offer {
  accepts: PaymentRequirement[];
  omitted: Array<{ network: string; reason: OmitReason }>;
  /** True when no rail could be offered at all. */
  allUnavailable: boolean;
  /** Seconds to wait, when the only reason was a rate limit. */
  retryAfterSeconds?: number;
  /** Binding actually used for the lnbtc rail, when one was minted. */
  binding?: { requestHash: string; headers: string[] };
  /**
   * Present only when the entry declares an lnbtc rail. The router adds
   * `not_offered_route` when it is absent, so "this path is not priced in
   * bitcoin" and "bitcoin was offered" never look the same in the log.
   */
  lnbtc?: { outcome: LnbtcAttemptOutcome; reason?: OmitReason };
}

/** Coarse outcome for the attempt log, from the fine-grained omission reason. */
export function lnbtcOutcomeFor(reason: OmitReason): LnbtcAttemptOutcome {
  switch (reason) {
    case "mint_timeout":
      return "omitted_timeout";
    case "mint_capacity":
    case "mint_budget_unavailable":
      return "omitted_capacity";
    case "mint_rate_limited":
      return "omitted_rate_limited";
    case "lnbtc_degraded":
    case "mint_breaker_open":
      return "omitted_degraded";
    case "lnbtc_disabled":
    case "mint_failed":
    case "invalid_rail":
      return "omitted_error";
  }
}

export interface MintInvoice {
  invoice: string;
  paymentHash: string;
}

export interface BuildOffersOptions {
  entry: PriceEntryConfig;
  ctx: RequirementContext;
  /** Request binding input for the lnbtc rail (method/url/body/headers). */
  binding: BindingInput;
  /** Path, for the breaker's log line only. Never a secret. */
  path?: string;
  /** Undefined when NWC is not configured. */
  lnbtc?: {
    gate: LnbtcGate;
    /** Per-client bucket, in memory. */
    limiter: ClientMintLimiter;
    /** Shared global bucket and outstanding-invoice cap. */
    budget: MintBudget;
    clientKey: string;
    /**
     * The invoice breaker, when one is running. While it is open no mint is
     * attempted: a wallet that answers `get_info` but stalls on `make_invoice`
     * would otherwise cost every unpaid request the full mint timeout.
     */
    breaker?: {
      isOpen: () => boolean;
      recordFailure: (
        failure: { category: "rejected" | "auth" | "unreachable" | "unknown"; upstreamStatus: number | null; upstreamMessage: string },
        context?: { path?: string }
      ) => void;
      recordSuccess: () => void;
    };
    /** Bound on the whole mint, enforced here as well as in the client. */
    mintTimeoutMs?: number;
    /** Counters for /health. Optional so a test can build offers without one. */
    metrics?: MintMetrics;
    /**
     * Called with the signing key of an invoice the wallet just minted, which is
     * the authoritative receiver pubkey (see `normaliseNodePubkey` — the
     * `get_info` form is x-only and its y-parity is a guess).
     */
    observePayee?: (pubkey: string) => void;
    mint: (params: {
      amountMsat: number;
      descriptionHash: string;
      expirySeconds: number;
    }) => Promise<MintInvoice>;
  };
  /** Injectable clock for the limiter. */
  nowMs?: number;
}

/**
 * Build the offer for a path. Never throws: a rail that cannot be built is
 * omitted, and the caller decides what to do with an empty offer.
 */
export async function buildOffers(options: BuildOffersOptions): Promise<Offer> {
  const accepts: PaymentRequirement[] = [];
  const omitted: Offer["omitted"] = [];
  let retryAfterSeconds: number | undefined;
  let binding: Offer["binding"];
  let lnbtcStatus: Offer["lnbtc"];
  /** Record both the fine-grained omission and its coarse log outcome. */
  const note = (reason: OmitReason) => {
    lnbtcStatus = { outcome: lnbtcOutcomeFor(reason), reason };
  };

  for (const rail of options.entry.rails) {
    if (!isLnbtcNetwork(rail.network)) {
      const built = buildEip155Requirement(rail, options.ctx);
      if (!built.ok) {
        omitted.push({ network: rail.network, reason: "invalid_rail" });
        continue;
      }
      accepts.push(built.requirement);
      continue;
    }

    // ---- lnbtc ----
    const lnbtc = options.lnbtc;
    if (!lnbtc) {
      note("lnbtc_disabled");
      omitted.push({ network: rail.network, reason: "lnbtc_disabled" });
      continue;
    }
    if (!lnbtc.gate.canOffer()) {
      lnbtc.metrics?.recordOmission("degraded");
      note("lnbtc_degraded");
      omitted.push({ network: rail.network, reason: "lnbtc_degraded" });
      continue;
    }
    if (lnbtc.breaker?.isOpen()) {
      // The wallet already failed a mint recently. Trying again on every unpaid
      // request is exactly the cost this breaker exists to stop.
      lnbtc.metrics?.recordOmission("degraded");
      note("mint_breaker_open");
      omitted.push({ network: rail.network, reason: "mint_breaker_open" });
      retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, 1);
      continue;
    }

    const amountMsat = Number(rail.amount);
    const hash = computeRequestHash(options.binding);

    const nowMs = options.nowMs ?? Date.now();

    // Cheap local refusal first: one caller's burst must not reach the wallet,
    // and it must not spend a shared token either.
    const client = lnbtc.limiter.tryTake(lnbtc.clientKey, nowMs);
    if (!client.ok) {
      lnbtc.metrics?.recordOmission("rate_limited");
      note("mint_rate_limited");
      omitted.push({ network: rail.network, reason: "mint_rate_limited" });
      retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, client.retryAfterSeconds ?? 1);
      continue;
    }

    // Shared global ceiling. Unreachable store = no mint: an unverifiable
    // budget is not a budget, and this is the same fail-closed posture as the
    // replay store.
    const global = await lnbtc.budget.takeGlobal();
    if (global === "unavailable") {
      lnbtc.metrics?.recordOmission("capacity");
      note("mint_budget_unavailable");
      omitted.push({ network: rail.network, reason: "mint_budget_unavailable" });
      retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, 5);
      continue;
    }
    if (global === "limited") {
      lnbtc.metrics?.recordOmission("capacity");
      note("mint_capacity");
      omitted.push({ network: rail.network, reason: "mint_capacity" });
      retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, 1);
      continue;
    }

    // Outstanding-invoice ceiling, shared: this is what keeps a crawl from
    // filling the receiver node's pending store.
    const handle = randomBytes(8).toString("hex");
    // The slot lives a minute past the invoice so it cannot be released while
    // the invoice is still payable.
    const expiresAtMs = nowMs + options.ctx.maxTimeoutSeconds * 1000 + 60_000;
    const reserved = await lnbtc.budget.reserve(handle, expiresAtMs);
    if (reserved === "unavailable") {
      lnbtc.metrics?.recordOmission("capacity");
      note("mint_budget_unavailable");
      omitted.push({ network: rail.network, reason: "mint_budget_unavailable" });
      retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, 5);
      continue;
    }
    if (reserved === "capacity") {
      lnbtc.metrics?.recordOmission("capacity");
      note("mint_capacity");
      omitted.push({ network: rail.network, reason: "mint_capacity" });
      retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, 30);
      continue;
    }

    let minted: MintInvoice | null = null;
    let failure: "timeout" | "error" = "error";
    const mintTimeoutMs = lnbtc.mintTimeoutMs ?? DEFAULT_MINT_TIMEOUT_MS;
    try {
      // The client bounds the relay exchange too; this is the outer bound that
      // also covers a future invoice backend. `null` means the deadline passed,
      // and any invoice minted after it is discarded — never stored or offered.
      minted = await within(
        lnbtc.mint({
          amountMsat,
          descriptionHash: hash.requestHash,
          expirySeconds: options.ctx.maxTimeoutSeconds,
        }),
        mintTimeoutMs
      );
      if (minted === null) failure = "timeout";
    } catch (err) {
      failure = err instanceof NwcError && err.kind === "timeout" ? "timeout" : "error";
    }

    if (minted === null) {
      // Free the slot now rather than at its expiry: no invoice exists.
      void lnbtc.budget.release(handle);
      // A failed mint is a real backend failure, not just this request's bad
      // luck: feed the breaker so the next 402 does not pay for it again.
      if (failure === "timeout") lnbtc.metrics?.recordTimeout();
      else lnbtc.metrics?.recordOmission("error");
      lnbtc.breaker?.recordFailure(
        {
          category: failure === "timeout" ? "unreachable" : "unknown",
          upstreamStatus: null,
          upstreamMessage:
            failure === "timeout"
              ? `mint did not answer within ${mintTimeoutMs} ms`
              : "mint failed",
        },
        ...(options.path ? [{ path: options.path }] : [])
      );
      const reason: OmitReason = failure === "timeout" ? "mint_timeout" : "mint_failed";
      note(reason);
      omitted.push({ network: rail.network, reason });
      continue;
    }

    // Name the slot after the invoice so a settlement can free it early. Not
    // awaited: a slow store must not add itself to the 402's latency, and an
    // adopt that never lands only costs one slot until its expiry.
    void lnbtc.budget.adopt(handle, minted.paymentHash);

    lnbtcStatus = { outcome: "offered" };
    lnbtc.metrics?.recordMint();
    lnbtc.breaker?.recordSuccess();

    // The minted invoice's recovered signing key is the one fact about the
    // receiver that cannot be stale or mis-lifted, so it wins for this offer and
    // is fed back to the runtime for the verify path.
    let payee = options.ctx.lnbtcPayTo;
    try {
      const decoded = decodeBolt11(minted.invoice);
      if (decoded.signingKey) {
        payee = decoded.signingKey;
        if (payee !== options.ctx.lnbtcPayTo) lnbtc.observePayee?.(payee);
      }
    } catch {
      // An invoice we cannot decode is still a valid invoice to hand out; the
      // configured payee stands and verification will decide.
    }

    const built = buildLnbtcRequirement(rail, { ...options.ctx, lnbtcPayTo: payee }, {
      invoice: minted.invoice,
      requestHash: hash.requestHash,
      requestBindingParams: hash.requestBindingParams,
    });
    if (!built.ok) {
      omitted.push({ network: rail.network, reason: "invalid_rail" });
      continue;
    }
    accepts.push(built.requirement);
    binding = { requestHash: hash.requestHash, headers: hash.requestBindingParams.headers };
  }

  return {
    accepts,
    omitted,
    allUnavailable: accepts.length === 0,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(binding ? { binding } : {}),
    ...(lnbtcStatus ? { lnbtc: lnbtcStatus } : {}),
  };
}
