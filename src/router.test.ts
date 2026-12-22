/**
 * Router regression test — 0.3.x (x402 v2, multi-rail, token store)
 *
 * The ordering bug this suite was born for is still the first thing it asserts:
 * the router runs the content-existence check before any pricing, so an unknown
 * path under a non-zero-priced section is 404, never a payable 402.
 *
 * Everything else pins the 0.3.0 swap-over:
 *
 *   - `PAYMENT-SIGNATURE` is the only payment header read; `X-PAYMENT` is inert
 *     and appears in the attempt log by name only;
 *   - the 402 body and `PAYMENT-REQUIRED` header are the same bytes, are
 *     `no-store`, carry `X-MDF-Version: 1` and never a `WWW-Authenticate`;
 *   - a degraded rail is omitted and the others are unaffected; a route with no
 *     surviving rail is 503 + `Retry-After`, never a 402 with an empty accepts;
 *   - the token endpoint mints only against a verified payment in the same
 *     request, on the shared store, and never for a per-fetch section;
 *   - a paid 200 carries `PAYMENT-RESPONSE`.
 *
 * Everything runs against a mocked facilitator (no network, no wallet).
 *
 * Run with: bun run src/router.test.ts
 */

import { join } from "path";
import { handleRequest } from "./router.ts";
import { FacilitatorPool } from "./payment/facilitator.ts";
import { LnbtcGate } from "./payment/lnbtc/availability.ts";
import { MemoryMintBudget } from "./payment/lnbtc/mint-budget.ts";
import { MemoryReplayStore } from "./payment/lnbtc/replay-store.ts";
import { MintMetrics } from "./payment/lnbtc/metrics.ts";
import { computeRequestHash } from "./payment/lnbtc/binding.ts";
import { createHash } from "node:crypto";
import { MemoryTokenStore, validateToken } from "./auth/token-store.ts";
import type { LoadedConfig, LnbtcRuntime } from "./config/loader.ts";

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${(err as Error).message}`);
    failed++;
  }
}

function assert(condition: boolean, msg: string) {
  if (!condition) throw new Error(msg);
}

function assertEquals(actual: unknown, expected: unknown, msg: string) {
  if (actual !== expected) {
    throw new Error(
      `${msg}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`
    );
  }
}

async function mute<T>(fn: () => T | Promise<T>): Promise<T> {
  const realLog = console.log;
  const realErr = console.error;
  const realWarn = console.warn;
  console.log = () => {};
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = realLog;
    console.error = realErr;
    console.warn = realWarn;
  }
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const CONTENT_DIR = join(import.meta.dir, "..", "content");
const FAC_URL = "http://facilitator.example";
const RPC_URL = "https://rpc.example";
const WALLET = "0xa7D911138322aF8823642beA2b174dFaC2725fB7";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const LNBTC = "lnbtc:000000000019d6689c085ae165831e93";
const PAYER = "0xBB12e7F39F734aD962c50dDbE91F73557Bf9A93B";
const SETTLE_TX = "0x" + "ab".repeat(32);
const NODE = "02" + "cd".repeat(32);

const rail = (amount: string, network = "eip155:8453", asset = USDC) => ({
  scheme: "exact",
  network,
  asset,
  amount,
});

function makeLnbtc(mode: "available" | "rate_limited" | "degraded"): LnbtcRuntime {
  const available = mode !== "degraded";
  const gate = new LnbtcGate({ enabled: true });
  gate.applyCheck(
    available
      ? { status: "pass", methods: ["make_invoice"], unverified: false }
      : { status: "unreachable", reason: "relay down" }
  );
  return {
    enabled: true,
    network: LNBTC,
    payeePubkey: NODE,
    client: {
      makeInvoice: async () => ({ invoice: "lnbc200n1p3minted", paymentHash: "aa".repeat(32) }),
    },
    gate,
    limiter: {
      tryTake: () =>
        mode === "rate_limited" ? { ok: false, retryAfterSeconds: 7 } : { ok: true },
    },
    budget: new MemoryMintBudget({ capacity: 60, perMinute: 180, maxOutstanding: 240 }),
    replay: { claim: async () => "claimed", health: async () => "ok", close: () => {} },
    invoiceExpirySeconds: 300,
    metrics: { recordMint: () => {}, recordTimeout: () => {}, recordOmission: () => {}, snapshot: () => ({}) },
    mintTimeoutMs: 2000,
    maxOutstanding: 240,
    breaker: { initialBackoffMs: 5000, maxBackoffMs: 300000 },
    breakerRuntime: {
      isOpen: () => false,
      recordFailure: () => {},
      recordSuccess: () => {},
      retryAfterSeconds: () => 7,
      snapshot: () => ({
        status: "degraded",
        since: new Date(0).toISOString(),
        category: "unreachable",
        next_retry: new Date(7000).toISOString(),
      }),
      stop: () => {},
    },
  } as unknown as LnbtcRuntime;
}

function makeLoaded(
  options: { lnbtc?: "available" | "rate_limited" | "degraded" | "disabled" } = {}
): LoadedConfig {
  const lnbtcMode = options.lnbtc ?? "degraded";
  return {
    contentDir: CONTENT_DIR,
    walletAddress: WALLET,
    mdfJson: "{}",
    config: {
      site: { url: "https://example.com", name: "Test" },
      content: { dir: CONTENT_DIR, dialect: "commonmark", frontmatter: true, math: false },
      pricing: {
        default: { rails: [rail("100")] },
        sections: {
          "/": { rails: [] },
          "/docs/**": { rails: [] },
          "/micropayment/**": { rails: [rail("1000", LNBTC, "BTC")] },
          "/premium/**": { rails: [rail("10000")] },
          "/private/**": { rails: [rail("100000")], access: "token" },
          "/testnet/**": { rails: [rail("1000", "eip155:84532", USDC_SEPOLIA)] },
          "/showcase/**": { rails: [rail("20000"), rail("20000", LNBTC, "BTC")] },
        },
      },
      token_store: "memory",
      auth: { endpoint: "/mdf/auth", token_ttl_seconds: 86400 },
      signals: { ai_train: false, ai_input: true, search: true, human_only: false },
      dashboard: { enabled: false, port: 9090 },
      payment: { max_timeout_seconds: 300 },
      server: { trusted_proxies: [] },
    } as unknown as LoadedConfig["config"],
    tokenStore: new MemoryTokenStore(),
    tokenStoreBackend: "memory",
    facilitator: { legs: [FAC_URL], timeoutMs: 1500, rpc: { "eip155:8453": RPC_URL } },
    pool: new FacilitatorPool({ legs: [FAC_URL], timeoutMs: 1500, rpc: { "eip155:8453": RPC_URL } }),
    replayStore: null,
    lnbtc: lnbtcMode === "disabled" ? null : makeLnbtc(lnbtcMode),
    valkey: null,
  } as LoadedConfig;
}

const loaded = makeLoaded();

async function request(
  path: string,
  init: RequestInit = {},
  config: LoadedConfig = loaded
): Promise<Response> {
  return mute(() => handleRequest(new Request(`https://example.com${path}`, init), config));
}

/** Capture the structured log lines a request emits. */
async function captureLogs(
  fn: () => Promise<Response>
): Promise<{ res: Response; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = [];
  const realLog = console.log;
  console.log = (line: string) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") lines.push(parsed);
    } catch {
      lines.push({ raw: line });
    }
  };
  try {
    const res = await fn();
    return { res, lines };
  } finally {
    console.log = realLog;
  }
}

// ---------------------------------------------------------------------------
// Facilitator mock
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
interface Call {
  url: string;
  method: string;
}
let calls: Call[] = [];
let verifyResp: { status: number; body: string };
let verifyThrows = false;
let settleResp: { status: number; body: string };

function resetMock() {
  calls = [];
  verifyThrows = false;
  verifyResp = { status: 200, body: JSON.stringify({ isValid: true, payer: PAYER }) };
  settleResp = {
    status: 200,
    body: JSON.stringify({ success: true, payer: PAYER, transaction: SETTLE_TX, network: "eip155:8453" }),
  };
}

(globalThis as unknown as { fetch: unknown }).fetch = async (
  url: unknown,
  init?: { method?: string }
) => {
  const u = String(url);
  calls.push({ url: u, method: init?.method ?? "GET" });
  const mk = (r: { status: number; body: string }) =>
    new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json" } });
  if (u.includes(FAC_URL + "/verify")) {
    if (verifyThrows) throw new Error("fetch failed: ECONNREFUSED");
    return mk(verifyResp);
  }
  if (u.includes(FAC_URL + "/settle")) return mk(settleResp);
  if (u.includes(RPC_URL)) {
    return mk({
      status: 200,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(63) + "1" }),
    });
  }
  throw new Error("unexpected fetch: " + u);
};

function callsTo(sub: string): Call[] {
  return calls.filter((c) => c.url.includes(sub));
}

// ---------------------------------------------------------------------------
// Payment header helpers
// ---------------------------------------------------------------------------

/** The configured 402 offer for a path, as JSON. */
async function offerFor(
  path: string,
  config: LoadedConfig = loaded
): Promise<Record<string, unknown>> {
  const res = await request(path, { headers: { Accept: "text/markdown" } }, config);
  assertEquals(res.status, 402, `expected a 402 offer for ${path}`);
  return (await res.json()) as Record<string, unknown>;
}

let nonceSeq = 0;
function nextNonce(): string {
  nonceSeq++;
  return "0x" + nonceSeq.toString(16).padStart(64, "0");
}

/** A v2 PaymentPayload for one of the offer's `accepts[]` entries. */
function paymentFor(offer: Record<string, unknown>, index = 0): string {
  const accepted = (offer.accepts as Array<Record<string, unknown>>)[index];
  const payload = {
    x402Version: 2,
    accepted,
    payload: {
      signature: "0x" + "cd".repeat(65),
      authorization: {
        from: PAYER,
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: "0",
        validBefore: "9999999999",
        nonce: nextNonce(),
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

// ---------------------------------------------------------------------------
// Existence before pricing
// ---------------------------------------------------------------------------

console.log("\nExistence before pricing\n");

await test("unknown path under a non-zero-priced section returns 404, not 402", async () => {
  const res = await request("/premium/does-not-exist", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 404, "unknown paid-section path must be 404");
  assert(
    !res.headers.get("content-type")?.includes("application/json"),
    "404 is not a 402 offer body"
  );
});

await test("unknown path falling to the non-zero default price returns 404, not 402", async () => {
  const res = await request("/totally/unknown/path", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 404, "unknown default-priced path must be 404");
});

await test("unknown path under a free section still returns 404", async () => {
  const res = await request("/docs/nope", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 404, "free-section unknown path must remain 404");
});

await test("404 honours markdown negotiation with a markdown body", async () => {
  const res = await request("/premium/does-not-exist", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 404, "status");
  assert(res.headers.get("content-type")?.includes("text/markdown") ?? false, "markdown 404");
  assert((await res.text()).startsWith("# 404"), "markdown 404 heading");
});

await test("unknown path with a browser Accept header returns HTML 404", async () => {
  const res = await request("/premium/does-not-exist", { headers: { Accept: "text/html" } });
  assertEquals(res.status, 404, "status");
  assert(res.headers.get("content-type")?.includes("text/html") ?? false, "html 404");
});

console.log("\nMethods and existing resources\n");

await test("existing paid content without payment still returns 402", async () => {
  const res = await request("/premium/deep-dive", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 402, "real paid resource must still offer payment");
});

await test("existing free content returns 200", async () => {
  const res = await request("/docs/getting-started", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 200, "free content served");
});

await test("non-GET on an unknown content path is still 405, not 404", async () => {
  const res = await request("/premium/does-not-exist", { method: "POST" });
  assertEquals(res.status, 405, "POST to a content path is 405");
});

await test("non-GET on an existing content path is 405", async () => {
  const res = await request("/premium/deep-dive", { method: "DELETE" });
  assertEquals(res.status, 405, "DELETE is not a content method");
});

// ---------------------------------------------------------------------------
// The 402 itself
// ---------------------------------------------------------------------------

console.log("\n402 shape and headers\n");

await test("a 402 is no-store on every priced route and representation", async () => {
  for (const [path, accept] of [
    ["/premium/deep-dive", "text/markdown"],
    ["/premium/deep-dive", "text/html"],
    ["/testnet/intro", "text/markdown"],
  ] as const) {
    const res = await request(path, { headers: { Accept: accept } });
    assertEquals(res.status, 402, `status for ${path} (${accept})`);
    assertEquals(res.headers.get("cache-control"), "no-store", "cache-control");
  }
});

await test("PAYMENT-REQUIRED is the base64 of the body's exact bytes", async () => {
  const res = await request("/premium/deep-dive", { headers: { Accept: "text/markdown" } });
  const body = await res.text();
  const header = res.headers.get("payment-required");
  assert(!!header, "PAYMENT-REQUIRED present");
  assertEquals(
    Buffer.from(header as string, "base64").toString("utf8"),
    body,
    "header decodes to the body bytes"
  );
});

await test("a 402 carries X-MDF-Version: 1 and no WWW-Authenticate", async () => {
  const res = await request("/premium/deep-dive", { headers: { Accept: "text/markdown" } });
  assertEquals(res.headers.get("x-mdf-version"), "1", "protocol version header");
  assertEquals(res.headers.get("www-authenticate"), null, "no L402 challenge, ever");
});

await test("accepts[] carries the configured rail with payTo and the offer window", async () => {
  const body = await offerFor("/premium/deep-dive");
  const accepts = body.accepts as Array<Record<string, unknown>>;
  assertEquals(accepts.length, 1, "one rail configured");
  assertEquals(accepts[0].scheme, "exact", "scheme");
  assertEquals(accepts[0].network, "eip155:8453", "network");
  assertEquals(accepts[0].amount, "10000", "atomic amount");
  assertEquals(accepts[0].asset, USDC, "asset");
  assertEquals(accepts[0].payTo, WALLET, "payTo is the configured wallet");
  assertEquals(accepts[0].maxTimeoutSeconds, 300, "offer window");
  const extra = accepts[0].extra as Record<string, unknown>;
  assertEquals(extra.name, "USD Coin", "EIP-712 name from the vendored table");
  assertEquals(extra.version, "2", "EIP-712 version from the vendored table");
});

await test("extensions.mdf.info carries the spec version, a summary and the schema", async () => {
  const body = await offerFor("/premium/deep-dive");
  const mdf = (body.extensions as { mdf: Record<string, unknown> }).mdf;
  const info = mdf.info as Record<string, unknown>;
  assertEquals(info.version, "0.3.1", "spec version");
  assert(typeof info.price_summary === "string" && (info.price_summary as string).includes("10000"), "summary states the atomic amount");
  assert(typeof info.expires_at === "string", "expires_at present");
  assert(!!mdf.schema, "embedded schema present");
});

await test("the body is a v2 PaymentRequired: no v1 fields survive", async () => {
  const body = await offerFor("/premium/deep-dive");
  assertEquals(body.x402Version, 2, "x402Version");
  assertEquals(body.payment, undefined, "no v1 payment object");
  assertEquals(body.reason, undefined, "no v1 reason field");
});

// ---------------------------------------------------------------------------
// Requests: PAYMENT-SIGNATURE only
// ---------------------------------------------------------------------------

console.log("\nRequest headers\n");

await test("an X-PAYMENT-only request is unpaid, and logged by header name", async () => {
  resetMock();
  const { res, lines } = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/premium/deep-dive", {
        headers: { Accept: "text/markdown", "X-PAYMENT": "not-base64-not-json" },
      }),
      makeLoaded()
    )
  );
  assertEquals(res.status, 402, "X-PAYMENT buys nothing under the v2 hard cut");
  const attempt = lines.find((l) => l.event === "payment_attempt");
  assert(!!attempt, "an attempt line was emitted");
  assertEquals(attempt!.payment_header, "X-PAYMENT", "header named, value never logged");
  assert(!JSON.stringify(attempt).includes("not-base64"), "the header value is not logged");
});

await test("an oversized PAYMENT-SIGNATURE is refused before decoding", async () => {
  resetMock();
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": "A".repeat(20000) },
  });
  assertEquals(res.status, 402, "oversized header is an unpaid request");
  const body = (await res.json()) as { error: string };
  assertEquals(body.error, "invalid_payment", "coarse class");
  assertEquals(calls.length, 0, "nothing was sent upstream");
});

await test("a malformed PAYMENT-SIGNATURE is a coarse invalid_payment", async () => {
  resetMock();
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": "!!not base64!!" },
  });
  assertEquals(res.status, 402, "status");
  assertEquals(((await res.json()) as { error: string }).error, "invalid_payment", "class");
  assertEquals(calls.length, 0, "no upstream call");
});

await test("a v1-shaped payroll is not silently upgraded", async () => {
  resetMock();
  const envelope = Buffer.from(
    JSON.stringify({ x402Version: 1, scheme: "exact", network: "base", payload: {} })
  ).toString("base64");
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": envelope },
  });
  assertEquals(res.status, 402, "v1 payload is unpaid");
  assertEquals(((await res.json()) as { error: string }).error, "invalid_payment", "class");
});

await test("a payment for the wrong amount is refused as wrong_amount, with no settle", async () => {
  resetMock();
  const offer = await offerFor("/premium/deep-dive");
  const accepted = { ...(offer.accepts as Array<Record<string, unknown>>)[0], amount: "1" };
  const envelope = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted,
      payload: { signature: "0x00", authorization: { from: PAYER, nonce: nextNonce() } },
    })
  ).toString("base64");
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": envelope },
  });
  assertEquals(res.status, 402, "status");
  assertEquals(((await res.json()) as { error: string }).error, "wrong_amount", "class");
  assertEquals(calls.length, 0, "never reached the facilitator");
});

// ---------------------------------------------------------------------------
// Rails: degradation and omission
// ---------------------------------------------------------------------------

console.log("\nRails\n");

await test("a dual-rail route offers both rails", async () => {
  const available = makeLoaded({ lnbtc: "available" });
  const res = await request("/showcase/dual-rail", { headers: { Accept: "text/markdown" } }, available);
  const offer = (await res.json()) as Record<string, unknown>;
  const accepts = offer.accepts as Array<Record<string, unknown>>;
  assertEquals(accepts.length, 2, "two rails");
  assertEquals(accepts[0].network, "eip155:8453", "config order preserved");
  assertEquals(accepts[1].network, LNBTC, "lnbtc second");
  const summary = ((offer.extensions as { mdf: { info: { price_summary: string } } }).mdf.info
    .price_summary);
  assert(summary.includes("20000 msat"), `summary must state the lnbtc amount: ${summary}`);
});

await test("a degraded lnbtc rail is omitted and eip155 is unaffected", async () => {
  const offer = await offerFor("/showcase/dual-rail");
  const accepts = offer.accepts as Array<Record<string, unknown>>;
  // The fixture's lnbtc gate starts degraded.
  assertEquals(accepts.length, 1, "only the eip155 rail survives");
  assertEquals(accepts[0].network, "eip155:8453", "unchanged");
});

await test("an lnbtc-only route with a degraded rail is 503 + Retry-After, not an empty 402", async () => {
  const res = await request("/micropayment/intro", { headers: { Accept: "text/markdown" } });
  assertEquals(res.status, 503, "no rail can be offered");
  assertEquals(res.headers.get("cache-control"), "no-store", "no-store");
  assertEquals(res.headers.get("retry-after"), "7", "the breaker's next probe is the hint");
});

await test("an exhausted mint budget omits the lnbtc rail without erroring", async () => {
  const config = makeLoaded({ lnbtc: "rate_limited" });
  const showcase = await request("/showcase/dual-rail", { headers: { Accept: "text/markdown" } }, config);
  assertEquals(showcase.status, 402, "the eip155 rail still offers");
  const accepts = ((await showcase.json()) as { accepts: unknown[] }).accepts;
  assertEquals(accepts.length, 1, "lnbtc omitted by the budget");

  const onlyLnbtc = await request("/micropayment/intro", { headers: { Accept: "text/markdown" } }, config);
  assertEquals(onlyLnbtc.status, 503, "an lnbtc-only route has nothing left to offer");
  assert(
    Number(onlyLnbtc.headers.get("retry-after") ?? 0) > 0,
    "a retry hint is carried when the only reason was the budget"
  );
});

// ---------------------------------------------------------------------------
// Caching safety on the payment path
// ---------------------------------------------------------------------------

console.log("\nConditional requests\n");

await test("unpaid If-None-Match on a priced route returns 402, not 304", async () => {
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "If-None-Match": "*" },
  });
  assertEquals(res.status, 402, "status");
  assertEquals(res.headers.get("cache-control"), "no-store", "cache-control");
});

await test("free 200 keeps no-cache and its validators, and still 304s", async () => {
  const first = await request("/docs/getting-started", { headers: { Accept: "text/markdown" } });
  assertEquals(first.status, 200, "status");
  assertEquals(first.headers.get("cache-control"), "no-cache", "free cache-control");
  assert(!!first.headers.get("etag"), "free ETag present");
  assert(!!first.headers.get("last-modified"), "free Last-Modified present");

  const second = await request("/docs/getting-started", {
    headers: { Accept: "text/markdown", "If-None-Match": first.headers.get("etag") ?? "" },
  });
  assertEquals(second.status, 304, "free conditional 304");
});

await test("HEAD carries Vary: Accept and a representation ETag", async () => {
  const res = await request("/docs/getting-started", {
    method: "HEAD",
    headers: { Accept: "text/markdown" },
  });
  assertEquals(res.status, 200, "HEAD status");
  assertEquals(res.headers.get("vary"), "Accept", "HEAD Vary");
  assert(!!res.headers.get("etag"), "HEAD ETag");
});

await test("cross-representation conditional request does not 304 via the router", async () => {
  const md = await request("/docs/getting-started", { headers: { Accept: "text/markdown" } });
  const mdEtag = md.headers.get("etag") ?? "";
  const cross = await request("/docs/getting-started", {
    headers: { Accept: "text/html", "If-None-Match": mdEtag },
  });
  assertEquals(cross.status, 200, "HTML request with markdown ETag must be 200");
});

// ---------------------------------------------------------------------------
// The paid path (mocked facilitator)
// ---------------------------------------------------------------------------

console.log("\nPaid path\n");

await test("a verified and settled payment serves the content with PAYMENT-RESPONSE", async () => {
  resetMock();
  const offer = await offerFor("/premium/deep-dive");
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": paymentFor(offer) },
  });
  assertEquals(res.status, 200, "paid request served");
  assertEquals(callsTo("/verify").length, 1, "verify called once");
  assertEquals(callsTo("/settle").length, 1, "settle called once");

  const header = res.headers.get("payment-response");
  assert(!!header, "PAYMENT-RESPONSE present");
  const decoded = JSON.parse(Buffer.from(header as string, "base64").toString("utf8"));
  assertEquals(decoded.success, true, "success");
  assertEquals(decoded.transaction, SETTLE_TX, "settlement tx");
  assertEquals(decoded.network, "eip155:8453", "network");
  assertEquals(decoded.payer, PAYER, "payer");
  assert((await res.text()).includes("Deep Dive"), "content body served");
});

await test("a structured /verify denial is a 402 whatever the HTTP status, and never settles", async () => {
  resetMock();
  verifyResp = {
    status: 500,
    body: JSON.stringify({
      isValid: false,
      invalidReason: "unexpected_error",
      invalidReasonDetails: "…FiatTokenV2: authorization is used or canceled…",
    }),
  };
  const offer = await offerFor("/premium/deep-dive");
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": paymentFor(offer) },
  });
  assertEquals(res.status, 402, "a used nonce is a denial");
  assertEquals(callsTo("/settle").length, 0, "a rejected payment must never reach /settle");
  const body = (await res.json()) as { error: string };
  assert(!JSON.stringify(body).includes("FiatTokenV2"), "upstream detail never reaches the wire");
  assert(!JSON.stringify(body).includes("authorization is used"), "no revert text");
});

await test("a facilitator outage is a 503, not a payment denial", async () => {
  resetMock();
  verifyThrows = true;
  const offer = await offerFor("/premium/deep-dive");
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": paymentFor(offer) },
  });
  assertEquals(res.status, 503, "outage is not a denial");
});

await test("a settle error that cannot be confirmed on-chain fails closed with 503", async () => {
  resetMock();
  settleResp = {
    status: 200,
    body: JSON.stringify({ success: false, errorReason: "unexpected_error" }),
  };
  const offer = await offerFor("/premium/deep-dive");
  const res = await request("/premium/deep-dive", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": paymentFor(offer) },
  });
  assertEquals(res.status, 503, "unconfirmed settlement must not serve");
});

// ---------------------------------------------------------------------------
// Token tier
// ---------------------------------------------------------------------------

console.log("\nToken tier\n");

function postToken(
  endpoint: string,
  opts: { body?: unknown; payment?: string; rawBody?: string; config?: LoadedConfig } = {}
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.payment) headers["PAYMENT-SIGNATURE"] = opts.payment;
  return mute(() =>
    handleRequest(
      new Request(`https://example.com${endpoint}`, {
        method: "POST",
        headers,
        body: opts.rawBody ?? JSON.stringify(opts.body ?? { resource: "/private/internals" }),
      }),
      opts.config ?? makeLoaded()
    )
  );
}

await test("unpaid POST /mdf/auth → 402 offer, no token", async () => {
  resetMock();
  const res = await postToken("/mdf/auth");
  assertEquals(res.status, 402, "expected 402");
  const body = (await res.json()) as Record<string, unknown>;
  assert(!("token" in body), "no token may be issued without payment");
  assertEquals(callsTo("/verify").length, 0, "no payment header means no facilitator call");
});

await test("unpaid POST /mdf/pay → 402, no token (alias is gated too)", async () => {
  resetMock();
  const res = await postToken("/mdf/pay");
  assertEquals(res.status, 402, "expected 402");
  assert(!("token" in (await res.json())), "no token");
});

await test("GET /mdf/auth → 405", async () => {
  const res = await request("/mdf/auth");
  assertEquals(res.status, 405, "only POST issues tokens");
});

await test("a paid POST /mdf/auth mints a token scoped to the section, with PAYMENT-RESPONSE", async () => {
  resetMock();
  const config = makeLoaded();
  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const res = await postToken("/mdf/auth", { payment: paymentFor(offer), config });
  assertEquals(res.status, 200, "a paid request must mint a token");
  assertEquals(res.headers.get("cache-control"), "no-store", "token response must be no-store");
  assert(!!res.headers.get("payment-response"), "token issuance carries PAYMENT-RESPONSE");

  const body = (await res.json()) as { token: string };
  assert(typeof body.token === "string" && body.token.length > 0, "token string");

  const validated = await validateToken(config.tokenStore, `Bearer ${body.token}`, "/private/internals");
  assertEquals(validated.ok, true, "token authorises the paid section");
  if (validated.ok) {
    assertEquals(validated.record.pathScope, "/private/", "scope is the paid section");
    assertEquals(validated.record.issuedTo, PAYER, "issuer is the verified payer");
    assertEquals(validated.record.txHash, SETTLE_TX, "tx hash is the facilitator settlement");
  }
});

await test("the issued token serves its own section, and only its own section", async () => {
  resetMock();
  const config = makeLoaded();
  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const token = ((await (await postToken("/mdf/auth", { payment: paymentFor(offer), config })).json()) as {
    token: string;
  }).token;

  const own = await request(
    "/private/internals",
    { headers: { Accept: "text/markdown", Authorization: `Bearer ${token}` } },
    config
  );
  assertEquals(own.status, 200, "token must serve the paid section");
  assertEquals(own.headers.get("payment-response"), null, "a token fetch is not a new settlement");

  const cross = await request(
    "/premium/deep-dive",
    { headers: { Accept: "text/markdown", Authorization: `Bearer ${token}` } },
    config
  );
  assertEquals(cross.status, 402, "a token must not authorise a sibling section");
});

await test("a wrong secret, or the same id with a short secret, is refused", async () => {
  resetMock();
  const config = makeLoaded();
  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const token = ((await (await postToken("/mdf/auth", { payment: paymentFor(offer), config })).json()) as {
    token: string;
  }).token;
  const [id, secret] = token.split(".");

  const wrong = await validateToken(config.tokenStore, `Bearer ${id}.${"00".repeat(32)}`, "/private/internals");
  assertEquals(wrong.ok, false, "wrong secret rejected");
  const short = await validateToken(config.tokenStore, `Bearer ${id}.${secret.slice(0, 10)}`, "/private/internals");
  assertEquals(short.ok, false, "malformed secret rejected");
});

await test("a replayed payment mints no token and settles nothing", async () => {
  resetMock();
  verifyResp = {
    status: 500,
    body: JSON.stringify({ isValid: false, invalidReason: "unexpected_error" }),
  };
  const config = makeLoaded();
  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  // The offer above already spent one verify: reset the counter of interest.
  calls = [];
  const res = await postToken("/mdf/auth", { payment: paymentFor(offer), config });
  assertEquals(res.status, 402, "a used nonce must not mint a token");
  assert(!("token" in (await res.json())), "no token on a replayed payment");
  assertEquals(callsTo("/settle").length, 0, "no settle");
});

await test("a per-fetch section → 400, no token, nothing settled", async () => {
  resetMock();
  const res = await postToken("/mdf/auth", { body: { resource: "/testnet/intro" } });
  assertEquals(res.status, 400, "tokens are only for token-access sections");
  assertEquals(calls.length, 0, "a refused target must not touch the facilitator");
});

await test("missing resource → 400", async () => {
  resetMock();
  const res = await postToken("/mdf/auth", { body: {} });
  assertEquals(res.status, 400, "resource is required");
});

await test("oversized body → 413", async () => {
  resetMock();
  const res = await postToken("/mdf/auth", {
    rawBody: JSON.stringify({ resource: "/private/internals", pad: "x".repeat(70 * 1024) }),
  });
  assertEquals(res.status, 413, "body limit is enforced before any work");
});

await test("a client-asserted txHash/from in the body is ignored", async () => {
  resetMock();
  const config = makeLoaded();
  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const fakeTx = "0x" + "ee".repeat(32);
  const res = await postToken("/mdf/auth", {
    body: { resource: "/private/internals", txHash: fakeTx, from: "0x" + "0".repeat(40) },
    payment: paymentFor(offer),
    config,
  });
  assertEquals(res.status, 200, "the payment header is the only evidence needed");

  const token = ((await res.json()) as { token: string }).token;
  const validated = await validateToken(config.tokenStore, `Bearer ${token}`, "/private/internals");
  assert(validated.ok, "token validates");
  if (validated.ok) {
    assertEquals(validated.record.txHash, SETTLE_TX, "recorded tx is the facilitator's");
    assert(validated.record.txHash !== fakeTx, "a client-asserted txHash is never recorded");
  }
});

await test("a store that fails its probe is refused before any payment is settled", async () => {
  resetMock();
  const config = makeLoaded();
  (config as { tokenStore: unknown }).tokenStore = {
    put: async () => true,
    get: async () => null,
    delete: async () => {},
    putPending: async () => true,
    getPending: async () => null,
    health: async () => "unavailable",
    close: () => {},
  };
  const res = await postToken("/mdf/auth", { config });
  assertEquals(res.status, 503, "unavailable store is a 503");
  assertEquals(calls.length, 0, "no verify, no settle — the payer keeps their money");
});

await test("an unreachable token store denies with 503, never a token", async () => {
  resetMock();
  const config = makeLoaded();
  (config as { tokenStore: unknown }).tokenStore = {
    put: async () => false,
    get: async () => null,
    delete: async () => {},
    putPending: async () => true,
    getPending: async () => null,
    health: async () => "ok",
    close: () => {},
  };
  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const res = await postToken("/mdf/auth", { payment: paymentFor(offer), config });
  assertEquals(res.status, 503, "fail closed when the store refuses the write");
  assert(!("token" in (await res.json())), "no token");
});

// ---------------------------------------------------------------------------
// Idempotent token issuance: a settled payment whose token write failed
// ---------------------------------------------------------------------------

console.log("\nPaid-but-no-token recovery\n");

/** A memory store whose `put` can be made to fail for a window. */
function flappableStore() {
  const store = new MemoryTokenStore();
  const originalPut = store.put.bind(store);
  let putWorks = true;
  store.put = async (id, record, ttl) => (putWorks ? originalPut(id, record, ttl) : false);
  return {
    store,
    failWrites(on: boolean) {
      putWorks = !on;
    },
  };
}

await test("a store that fails after settle answers 503 + Retry-After and no token", async () => {
  resetMock();
  const config = makeLoaded();
  const flap = flappableStore();
  (config as { tokenStore: unknown }).tokenStore = flap.store;

  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const payment = paymentFor(offer);

  flap.failWrites(true);
  const res = await postToken("/mdf/auth", { payment, config });
  assertEquals(res.status, 503, "the payment settled but the token could not be written");
  assertEquals(res.headers.get("retry-after"), "5", "the client is told to retry");
  assert(!("token" in (await res.json())), "no token");
  assertEquals(callsTo("/settle").length, 1, "settled exactly once");
});

await test("retrying the same signature once the store is back issues the token, no second settle", async () => {
  resetMock();
  const config = makeLoaded();
  const flap = flappableStore();
  (config as { tokenStore: unknown }).tokenStore = flap.store;

  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const payment = paymentFor(offer);

  flap.failWrites(true);
  assertEquals((await postToken("/mdf/auth", { payment, config })).status, 503, "first attempt fails");
  assertEquals(callsTo("/settle").length, 1, "settled once");

  flap.failWrites(false);
  const retry = await postToken("/mdf/auth", { payment, config });
  assertEquals(retry.status, 200, "the retry issues the token");
  const body = (await retry.json()) as { token: string };
  assert(typeof body.token === "string", "a token is returned");
  assertEquals(callsTo("/settle").length, 1, "the retry does not settle again");
  assertEquals(callsTo("/verify").length, 1, "the retry does not re-verify either");

  const validated = await validateToken(flap.store, `Bearer ${body.token}`, "/private/internals");
  assertEquals(validated.ok, true, "the token validates");

  const header = retry.headers.get("payment-response");
  assert(!!header, "the retry still carries PAYMENT-RESPONSE");
  const decoded = JSON.parse(Buffer.from(header as string, "base64").toString("utf8"));
  assertEquals(decoded.transaction, SETTLE_TX, "with the original settlement tx");
});

await test("a second retry after issuance is rejected, with no further settle", async () => {
  resetMock();
  const config = makeLoaded();
  const flap = flappableStore();
  (config as { tokenStore: unknown }).tokenStore = flap.store;

  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const payment = paymentFor(offer);
  flap.failWrites(true);
  await postToken("/mdf/auth", { payment, config });
  flap.failWrites(false);
  assertEquals((await postToken("/mdf/auth", { payment, config })).status, 200, "issued on retry");

  const third = await postToken("/mdf/auth", { payment, config });
  assertEquals(third.status, 402, "one payment buys one token");
  assert(!("token" in (await third.json())), "no second token");
  assertEquals(callsTo("/settle").length, 1, "still exactly one settle");
});

await test("a retry that re-targets the payment at another section is refused", async () => {
  resetMock();
  const config = makeLoaded();
  const flap = flappableStore();
  (config as { tokenStore: unknown }).tokenStore = flap.store;

  // Two token sections, so re-targeting is meaningful.
  (config.config.pricing.sections as Record<string, unknown>)["/vault/**"] = {
    access: "token",
    rails: [rail("100000")],
  };

  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const payment = paymentFor(offer);
  flap.failWrites(true);
  await postToken("/mdf/auth", { payment, config });
  flap.failWrites(false);

  const other = await postToken("/mdf/auth", {
    payment,
    config,
    body: { resource: "/vault/notes" },
  });
  assertEquals(other.status, 402, "the payment is bound to the section it settled for");
  assert(!("token" in (await other.json())), "no token for the other section");
});

await test("a forged payload with someone else's identity cannot use their pending record", async () => {
  resetMock();
  const config = makeLoaded();
  const store = new MemoryTokenStore();
  (config as { tokenStore: unknown }).tokenStore = store;

  const offer = (await (await postToken("/mdf/auth", { config })).json()) as Record<string, unknown>;
  const accepted = (offer.accepts as Array<Record<string, unknown>>)[0];
  const identityPayment = paymentFor(offer);

  // Leave a pending (unissued) record by hand, exactly as a failed issue would.
  const decoded = JSON.parse(
    Buffer.from(identityPayment, "base64").toString("utf8")
  ) as { accepted: Record<string, unknown>; payload: { authorization: { from: string; nonce: string } } };
  const key = `${accepted.network}:${decoded.payload.authorization.from.toLowerCase()}:${decoded.payload.authorization.nonce.toLowerCase()}`;
  await store.putPending(
    key,
    {
      signatureHash: "00".repeat(32),
      pathScope: "/private/",
      resourcePath: "/private/internals",
      createdAt: Date.now(),
      issued: false,
    },
    900
  );

  const forged = await postToken("/mdf/auth", { payment: identityPayment, config });
  assertEquals(forged.status, 402, "a different signature on the same identity is refused");
  assert(!("token" in (await forged.json())), "no token");
  assertEquals(callsTo("/settle").length, 0, "and nothing is settled");
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

(globalThis as unknown as { fetch: unknown }).fetch = realFetch;


// ---------------------------------------------------------------------------
// The scheme invariant, and the log that makes the rail observable
// ---------------------------------------------------------------------------

console.log("\nlnbtc offer invariant and attempt log\n");

await test("an unpaid 402 still carries a fresh, unique, request-bound invoice", async () => {
  const mints: Array<{ hash: string; invoice: string }> = [];
  const config = makeLoaded({ lnbtc: "available" });
  config.lnbtc!.client = {
    makeInvoice: async (params: { descriptionHash: string }) => {
      const n = mints.length;
      // Distinct lengths and tails, like the real 533-char invoices.
      const invoice = `lnbc10n1p${"q".repeat(40 + n)}${String(n).padStart(4, "0")}`;
      mints.push({ hash: params.descriptionHash, invoice });
      return { invoice, paymentHash: `${n}`.repeat(64).slice(0, 64) };
    },
  } as unknown as LnbtcRuntime["client"];

  const first = await offerFor("/micropayment/intro", config);
  const second = await offerFor("/micropayment/intro", config);
  const firstEntry = (first.accepts as Array<Record<string, any>>)[0];
  const secondEntry = (second.accepts as Array<Record<string, any>>)[0];

  assertEquals(mints.length, 2, "one mint per unpaid challenge");
  assert(firstEntry.extra.invoice !== secondEntry.extra.invoice, "two challenges, two invoices");
  assertEquals(
    firstEntry.extra.requestHash,
    secondEntry.extra.requestHash,
    "the same request has the same binding"
  );

  const expected = computeRequestHash({
    method: "GET",
    url: "https://example.com/micropayment/intro",
    headers: { accept: "text/markdown" },
    boundHeaders: ["accept"],
  });
  assertEquals(firstEntry.extra.requestHash, expected.requestHash, "the binding is this request's");
  assertEquals(mints[0].hash, expected.requestHash, "the invoice commits to that binding");
  assertEquals(firstEntry.extra.invoice, mints[0].invoice, "the offer carries the invoice that was minted");
  assertEquals(mints[0].invoice, firstEntry.extra.invoice, "no substitution");
});

await test("the attempt log says offered for a priced lnbtc request", async () => {
  const { res, lines } = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/micropayment/intro", { headers: { Accept: "text/markdown" } }),
      makeLoaded({ lnbtc: "available" })
    )
  );
  assertEquals(res.status, 402, "unpaid");
  const attempt = lines.find((l) => l.event === "payment_attempt");
  assertEquals(attempt?.lnbtc, "offered", "the rail is named in the log");
});

await test("a USDC-only route logs not_offered_route, and a free route logs no lnbtc field", async () => {
  const priced = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/premium/deep-dive", { headers: { Accept: "text/markdown" } }),
      makeLoaded({ lnbtc: "available" })
    )
  );
  const pricedAttempt = priced.lines.find((l) => l.event === "payment_attempt");
  assertEquals(pricedAttempt?.lnbtc, "not_offered_route", "no lnbtc rail on this path");

  const free = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/docs/getting-started", { headers: { Accept: "text/markdown" } }),
      makeLoaded({ lnbtc: "available" })
    )
  );
  const freeAttempt = free.lines.find((l) => l.event === "payment_attempt");
  assertEquals(freeAttempt, undefined, "free content is not a payment attempt");
});

await test("a degraded rail is logged as omitted_degraded on the 503 path", async () => {
  const { res, lines } = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/micropayment/intro", { headers: { Accept: "text/markdown" } }),
      makeLoaded({ lnbtc: "degraded" })
    )
  );
  assertEquals(res.status, 503, "nothing offerable");
  assert(!!res.headers.get("retry-after"), "a retry hint accompanies the 503");
  const attempt = lines.find((l) => l.event === "payment_attempt");
  assertEquals(attempt?.lnbtc, "omitted_degraded", "reason in the log");
});

await test("an unreachable mint store fails closed with its own outcome label and health counter", async () => {
  const config = makeLoaded({ lnbtc: "available" });
  config.lnbtc!.metrics = new MintMetrics({ now: () => 1_700_000_000_000 });
  config.lnbtc!.budget = {
    gate: async () => "unavailable" as const,
    adopt: async () => {},
    release: async () => {},
    outstanding: async () => null,
    health: async () => "unreachable" as const,
    close: () => {},
  };
  const single = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/micropayment/intro", { headers: { Accept: "text/markdown" } }),
      config
    )
  );
  assertEquals(single.res.status, 503, "nothing offerable on the Lightning-only route");
  assertEquals(single.res.headers.get("retry-after"), "5", "Retry-After accompanies the 503");
  const singleAttempt = single.lines.find((l) => l.event === "payment_attempt");
  assertEquals(
    singleAttempt?.lnbtc,
    "omitted_store_unavailable",
    "a store-down gate has its own attempt-log outcome"
  );

  const dual = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/showcase/dual-rail", { headers: { Accept: "text/markdown" } }),
      config
    )
  );
  assertEquals(dual.res.status, 402, "EVM rail still offerable");
  const body = JSON.parse(await dual.res.text()) as { accepts: Array<{ network: string }> };
  assertEquals(body.accepts.length, 1, "lnbtc omitted, eip155 unaffected");
  assertEquals(body.accepts[0].network, "eip155:8453", "the surviving rail");
  const dualAttempt = dual.lines.find((l) => l.event === "payment_attempt");
  assertEquals(dualAttempt?.lnbtc, "omitted_store_unavailable", "lnbtc outcome in the log");

  const healthRes = await mute(() =>
    handleRequest(new Request("https://example.com/health"), config)
  );
  const health = (await healthRes.json()) as {
    lnbtc?: { omitted_5m?: Record<string, number> };
  };
  assertEquals(health.lnbtc?.omitted_5m?.store_unavailable, 2, "both requests counted");
  assertEquals(health.lnbtc?.omitted_5m?.capacity, 0, "not counted as a cap refusal");
  assertEquals(
    Object.keys(health.lnbtc!.omitted_5m!).join(","),
    "timeout,capacity,rate_limited,degraded,error,store_unavailable",
    "existing keys keep their order; store_unavailable is appended"
  );
});

await test("a paid retry may reuse its own invoice (the one dynamic field)", async () => {
  // The client paid the invoice it was offered; the server would mint a new one
  // for the retry. Settlement must follow the accepted invoice, not a fresh mint.
  const config = makeLoaded({ lnbtc: "available" });
  const preimage = "11".repeat(32);
  const paymentHash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
  const binding = computeRequestHash({
    method: "GET",
    url: "https://example.com/micropayment/intro",
    headers: { accept: "text/markdown" },
    boundHeaders: ["accept"],
  });
  const decoded = {
    currency: "bc" as const,
    amountMsat: 1000,
    timestamp: Math.floor(Date.now() / 1000) - 5,
    expirySeconds: 300,
    description: null,
    descriptionHash: binding.requestHash,
    paymentHash,
    payeePubkeyField: NODE,
    signingKey: NODE,
    features: [],
    fullyParsed: true,
  };
  config.lnbtc!.decodeInvoiceFrom = () => decoded;

  const offer = await offerFor("/micropayment/intro", config);
  const accepted = (offer.accepts as Array<Record<string, any>>)[0];
  const acceptedWithRealInvoice = {
    ...accepted,
    extra: { ...accepted.extra, invoice: "lnbc10n1pthisWasPaid", requestHash: binding.requestHash },
  };
  const payload = {
    x402Version: 2,
    accepted: acceptedWithRealInvoice,
    payload: { preimage },
  };
  const header = Buffer.from(JSON.stringify(payload)).toString("base64");

  const res = await request("/micropayment/intro", {
    headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": header },
  }, config);
  assertEquals(res.status, 200, `the paid retry is served: ${res.status}`);
  assert(!!res.headers.get("PAYMENT-RESPONSE"), "PAYMENT-RESPONSE is present");
  const settlement = JSON.parse(
    Buffer.from(res.headers.get("PAYMENT-RESPONSE")!, "base64").toString("utf8")
  ) as Record<string, unknown>;
  assertEquals(settlement.transaction, paymentHash, "settled on the accepted invoice's hash");
  assertEquals(settlement.network, LNBTC, "network");
  assert(!("payer" in settlement), "Lightning omits payer");
});


// ---------------------------------------------------------------------------
// exact/lnbtc issuance ordering (#119 regression tests)
// ---------------------------------------------------------------------------

console.log("\nlnbtc issuance ordering\n");

const FLOW_PREIMAGE = "22".repeat(32);

function makeLnbtcPaidHeader(options: { scheme?: string } = {}): { header: string; paymentHash: string; bindingHash: string } {
  const paymentHash = createHash("sha256")
    .update(Buffer.from(FLOW_PREIMAGE, "hex"))
    .digest("hex");
  const binding = computeRequestHash({
    method: "GET",
    url: "https://example.com/micropayment/intro",
    headers: { accept: "text/markdown" },
    boundHeaders: ["accept"],
  });
  const accepted = {
    scheme: options.scheme ?? "exact",
    network: LNBTC,
    amount: "1000",
    asset: "BTC",
    payTo: NODE,
    maxTimeoutSeconds: 300,
    extra: {
      assetTransferMethod: "bolt11",
      paymentFlow: "upfront",
      invoice: "lnbc10n1pthisWasPaid",
      requestHash: binding.requestHash,
      requestBindingProfile: "http:1",
      requestBindingParams: binding.requestBindingParams,
    },
  };
  const payload = { x402Version: 2, accepted, payload: { preimage: FLOW_PREIMAGE } };
  return {
    header: Buffer.from(JSON.stringify(payload)).toString("base64"),
    paymentHash,
    bindingHash: binding.requestHash,
  };
}

function makeLnbtcFlowConfig(options: { wrongBinding?: boolean } = {}) {
  const config = makeLoaded({ lnbtc: "available" });
  const counters = {
    mints: 0,
    gateCalls: 0,
    gateResult: "ok" as "ok" | "limited" | "capacity" | "unavailable",
    trace: [] as string[],
  };
  const { paymentHash, bindingHash } = makeLnbtcPaidHeader();
  const decoded = {
    currency: "bc" as const,
    amountMsat: 1000,
    timestamp: Math.floor(Date.now() / 1000) - 5,
    expirySeconds: 300,
    description: null,
    descriptionHash: options.wrongBinding ? "00".repeat(32) : bindingHash,
    paymentHash,
    payeePubkeyField: NODE,
    signingKey: NODE,
    features: [],
    fullyParsed: true,
  };
  config.lnbtc!.decodeInvoiceFrom = () => {
    counters.trace.push("validate");
    return decoded;
  };
  config.lnbtc!.client = {
    makeInvoice: async () => {
      counters.mints++;
      counters.trace.push("mint");
      const n = counters.mints;
      return {
        invoice: `lnbc10n1pstub${n}${"q".repeat(20)}`,
        paymentHash: createHash("sha256").update(`replacement-${n}-${Date.now()}`).digest("hex"),
      };
    },
  } as unknown as LnbtcRuntime["client"];
  config.lnbtc!.budget = {
    gate: async () => {
      counters.gateCalls++;
      counters.trace.push("gate");
      return counters.gateResult;
    },
    adopt: async () => {},
    release: async () => {},
    outstanding: async () => 0,
    health: async () => "ok" as const,
    close: () => {},
  };
  const replayStore = new MemoryReplayStore();
  config.lnbtc!.replay = {
    claim: async (network: string, hash: string, ttlSeconds: number) => {
      counters.trace.push("claim");
      return replayStore.claim(network, hash, ttlSeconds);
    },
    health: async () => "ok" as const,
    close: () => {},
  };
  return { config, counters };
}

function resetFlowCounters(counters: ReturnType<typeof makeLnbtcFlowConfig>["counters"]): void {
  counters.mints = 0;
  counters.gateCalls = 0;
  counters.trace.length = 0;
}

await test("(a) a valid paid retry settles with 0 mints and 0 gate calls", async () => {
  const { config, counters } = makeLnbtcFlowConfig();
  const { header } = makeLnbtcPaidHeader();
  const res = await request(
    "/micropayment/intro",
    { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": header } },
    config
  );
  assertEquals(res.status, 200, "paid retry is served");
  assert(!!res.headers.get("payment-response"), "PAYMENT-RESPONSE is present");
  assertEquals(counters.mints, 0, "no replacement invoice was minted");
  assertEquals(counters.gateCalls, 0, "the mint gate was not consulted");
  assert(
    !counters.trace.includes("gate") && !counters.trace.includes("mint"),
    `no gate or mint in the paid path: ${counters.trace.join(",")}`
  );
});

await test("(b) a replayed payload gets 402 replay_rejected with exactly 1 mint through the gate", async () => {
  const { config, counters } = makeLnbtcFlowConfig();
  const { header } = makeLnbtcPaidHeader();
  const first = await request(
    "/micropayment/intro",
    { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": header } },
    config
  );
  assertEquals(first.status, 200, "first use settles");
  assertEquals(counters.mints, 0, "first use mints nothing");
  assertEquals(counters.gateCalls, 0, "first use calls no gate");

  resetFlowCounters(counters);
  const replay = await request(
    "/micropayment/intro",
    { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": header } },
    config
  );
  const body = (await replay.json()) as { error?: string };
  assertEquals(replay.status, 402, "replay is refused with a challenge");
  assertEquals(body.error, "replay_rejected", "coarse error names the replay");
  assertEquals(counters.mints, 1, "one replacement invoice is minted");
  assertEquals(counters.gateCalls, 1, "the replacement mint went through one gate call");
  assertEquals(
    counters.trace.join(","),
    "validate,claim,gate,mint",
    "validation (including the replay claim) runs before the gate and mint"
  );
});

await test("(c) a malformed payload gets its 402 with at most 1 mint, through the gate", async () => {
  const cases: Array<{
    name: string;
    header: string;
    config: ReturnType<typeof makeLnbtcFlowConfig>;
    expectedTrace: string;
    expectedError?: string;
  }> = [
    {
      name: "bad base64",
      header: "!!not base64!!",
      config: makeLnbtcFlowConfig(),
      expectedTrace: "gate,mint",
      expectedError: "invalid_payment",
    },
    {
      name: "wrong scheme",
      header: makeLnbtcPaidHeader({ scheme: "upto" }).header,
      config: makeLnbtcFlowConfig(),
      expectedTrace: "gate,mint",
      expectedError: "wrong_recipient",
    },
    {
      name: "wrong binding",
      header: makeLnbtcPaidHeader().header,
      config: makeLnbtcFlowConfig({ wrongBinding: true }),
      expectedTrace: "validate,gate,mint",
      expectedError: "invalid_payment",
    },
  ];

  for (const c of cases) {
    const res = await request(
      "/micropayment/intro",
      { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": c.header } },
      c.config.config
    );
    const body = (await res.json()) as { error?: string };
    assertEquals(res.status, 402, `${c.name}: 402 challenge`);
    assertEquals(body.error, c.expectedError, `${c.name}: coarse error`);
    assertEquals(c.config.counters.mints, 1, `${c.name}: at most one replacement mint`);
    assertEquals(c.config.counters.gateCalls, 1, `${c.name}: mint went through the gate`);
    assertEquals(
      c.config.counters.trace.join(","),
      c.expectedTrace,
      `${c.name}: validation precedes gate and mint when validation ran`
    );
  }
});

await test("(c) a store-down gate on a malformed payload means 0 mints and the 503 path", async () => {
  const { config, counters } = makeLnbtcFlowConfig();
  counters.gateResult = "unavailable";
  const { res, lines } = await captureLogs(() =>
    handleRequest(
      new Request("https://example.com/micropayment/intro", {
        headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": "!!not base64!!" },
      }),
      config
    )
  );
  assertEquals(res.status, 503, "nothing can be offered when the store is down");
  assertEquals(res.headers.get("retry-after"), "5", "Retry-After accompanies the 503");
  assertEquals(counters.mints, 0, "no invoice was minted");
  assertEquals(counters.gateCalls, 1, "the gate was tried once");
  assertEquals(counters.trace.join(","), "gate", "gate only, never mint");
  const attempt = lines.find((l) => l.event === "payment_attempt");
  assertEquals(attempt?.lnbtc, "omitted_store_unavailable", "store-down outcome label");
});

await test("(d) validation runs before minting, asserted by call order", async () => {
  const wrongBinding = makeLnbtcFlowConfig({ wrongBinding: true });
  const header = makeLnbtcPaidHeader().header;
  const malformed = await request(
    "/micropayment/intro",
    { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": header } },
    wrongBinding.config
  );
  assertEquals(malformed.status, 402, "wrong-binding payload is rejected then challenged");
  assertEquals(
    wrongBinding.counters.trace.join(","),
    "validate,gate,mint",
    "wrong binding: decode/validate, then gate, then mint"
  );

  const replayFlow = makeLnbtcFlowConfig();
  const hdr = makeLnbtcPaidHeader().header;
  await request(
    "/micropayment/intro",
    { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": hdr } },
    replayFlow.config
  );
  resetFlowCounters(replayFlow.counters);
  const replayed = await request(
    "/micropayment/intro",
    { headers: { Accept: "text/markdown", "PAYMENT-SIGNATURE": hdr } },
    replayFlow.config
  );
  assertEquals(replayed.status, 402, "replay is challenged");
  assertEquals(
    replayFlow.counters.trace.join(","),
    "validate,claim,gate,mint",
    "replay: verify/claim, then gate, then mint"
  );
});


console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
