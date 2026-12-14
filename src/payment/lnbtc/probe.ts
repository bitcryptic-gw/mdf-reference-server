/**
 * The breaker's probe: prove the wallet can mint, not just answer.
 *
 * `get_info` is a trivial reply. A wallet whose invoice path is stalled — the
 * failure this breaker was wired for — answers it happily, so closing the
 * breaker on `get_info` alone would flap the rail: probe closes it, the next
 * unpaid request pays the mint timeout, the breaker opens again. Recovery
 * therefore has to be proven with one real `make_invoice`, bounded by the same
 * timeout a request would use.
 *
 * The probe invoice is deliberately not bound to any request: it is never
 * offered, never stored and never paid. It is created only while the breaker is
 * open, so a healthy wallet sees one extra invoice per *recovery*, not per probe
 * interval — the moment a mint succeeds the breaker closes and probing stops.
 */

import type { LightningFailure } from "../breaker.ts";
import { within } from "../deadline.ts";
import { checkNwcConnection, type NwcCheck } from "./availability.ts";

export interface ProbeClient {
  getInfo(): Promise<{ methods: string[] | null; pubkey?: string }>;
  makeInvoice(params: {
    amountMsat: number;
    descriptionHash: string;
    expirySeconds: number;
  }): Promise<{ invoice: string; paymentHash: string }>;
}

export interface ProbeOptions {
  client: ProbeClient;
  mintTimeoutMs: number;
  expirySeconds: number;
  /** Fixed description hash for the probe invoice. */
  descriptionHash: string;
  /** 1 sat: the smallest invoice the demo's routes use, and the cheapest probe. */
  amountMsat?: number;
}

export interface ProbeResult {
  /** The permission/connectivity verdict, for the gate. */
  check: NwcCheck;
  /** Null only when the wallet both answered *and* minted. */
  failure: LightningFailure | null;
}

export async function probeNwcAndMint(options: ProbeOptions): Promise<ProbeResult> {
  const check = await checkNwcConnection(options.client);
  if (check.status !== "pass") {
    return {
      check,
      failure: {
        category: check.status === "bad_credential" ? "auth" : "unreachable",
        upstreamStatus: null,
        upstreamMessage: check.reason.slice(0, 120),
      },
    };
  }

  const minted = await within(
    options.client.makeInvoice({
      amountMsat: options.amountMsat ?? 1000,
      descriptionHash: options.descriptionHash,
      expirySeconds: options.expirySeconds,
    }),
    options.mintTimeoutMs
  );
  if (minted === null) {
    return {
      check,
      failure: {
        category: "unreachable",
        upstreamStatus: null,
        upstreamMessage: `mint probe did not answer within ${options.mintTimeoutMs} ms`,
      },
    };
  }

  return { check, failure: null };
}
