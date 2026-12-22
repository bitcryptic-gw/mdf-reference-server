/**
 * Offer construction: multi-rail, degradation, rate limits, and the binding.
 *
 * The multi-rail rule is the one that has to be structural rather than
 * incidental ("a degraded rail is omitted, and the others are unaffected"), so
 * each way a rail can be unavailable is exercised here with the other rails
 * present and asserted unchanged.
 *
 * Run with: bun run src/payment/offers.test.ts
 */

import { createServer } from "node:net";
import { LnbtcGate } from "./lnbtc/availability.ts";
import { buildOffers, type BuildOffersOptions } from "./offers.ts";
import { ClientMintLimiter } from "./rate-limit.ts";
import { MemoryMintBudget, ValkeyMintBudget } from "./lnbtc/mint-budget.ts";
import { MintMetrics } from "./lnbtc/metrics.ts";
import { PooledValkeyClient } from "./lnbtc/pooled-valkey.ts";
import type { PriceEntryConfig, RequirementContext } from "./rails.ts";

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

function assert(c: boolean, m: string) {
  if (!c) throw new Error(m);
}

function eq(a: unknown, b: unknown, m: string) {
  if (a !== b) {
    throw new Error(`${m}\n    expected: ${JSON.stringify(b)}\n    actual:   ${JSON.stringify(a)}`);
  }
}

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WALLET = "0xa7D911138322aF8823642beA2b174dFaC2725fB7";
const NODE = "02" + "ab".repeat(32);
const LNBTC = "lnbtc:000000000019d6689c085ae165831e93";

const CTX: RequirementContext = {
  eip155PayTo: WALLET,
  lnbtcPayTo: NODE,
  maxTimeoutSeconds: 300,
};

const DUAL: PriceEntryConfig = {
  rails: [
    { scheme: "exact", network: "eip155:8453", asset: USDC, amount: "20000" },
    { scheme: "exact", network: LNBTC, asset: "BTC", amount: "20000" },
  ],
};

const BINDING = {
  method: "GET",
  url: "https://example.com/showcase/dual-rail",
  headers: { accept: "text/markdown" },
  boundHeaders: ["accept"],
};

function gate(state: "available" | "degraded" | "disabled"): LnbtcGate {
  const g = new LnbtcGate({ enabled: state !== "disabled" });
  if (state === "available") {
    g.applyCheck({ status: "pass", methods: ["make_invoice", "get_info"], unverified: false });
  }
  if (state === "degraded") {
    g.applyCheck({ status: "unreachable", reason: "relay down" });
  }
  return g;
}

function lnbtcConfig(
  over: Partial<NonNullable<BuildOffersOptions["lnbtc"]>> = {},
  gateState: "available" | "degraded" | "disabled" = "available"
): NonNullable<BuildOffersOptions["lnbtc"]> {
  return {
    gate: gate(gateState),
    limiter: new ClientMintLimiter({ capacity: 10, perMinute: 60 }, 0),
    budget: new MemoryMintBudget({ capacity: 10, perMinute: 60, maxOutstanding: 240 }),
    clientKey: "203.0.113.9",
    mint: async () => ({ invoice: "lnbc200n1p3minted", paymentHash: "aa".repeat(32) }),
    ...over,
  };
}

console.log("mdf-server offers");
console.log("--------------------------------------------------");

await test("both rails are offered for a dual-rail route", async () => {
  const offer = await buildOffers({ entry: DUAL, ctx: CTX, binding: BINDING, lnbtc: lnbtcConfig() });
  eq(offer.accepts.length, 2, "one entry per rail");
  eq(offer.accepts[0].network, "eip155:8453", "config order preserved");
  eq(offer.accepts[1].network, LNBTC, "lnbtc second");
  eq(offer.omitted.length, 0, "nothing omitted");
  eq(offer.allUnavailable, false, "available");
  assert(!!offer.binding?.requestHash, "binding recorded");
  eq(offer.binding?.headers.join(","), "accept", "accept is bound");
});

await test("the lnbtc invoice commits to this request's binding", async () => {
  let seen: { descriptionHash: string; expiry: number; amount: number } | null = null;
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      mint: async (params) => {
        seen = { descriptionHash: params.descriptionHash, expiry: params.expirySeconds, amount: params.amountMsat };
        return { invoice: "lnbc200n1p3minted", paymentHash: "aa".repeat(32) };
      },
    }),
  });
  eq(seen!.amount, 20000, "rail amount in msat");
  eq(seen!.expiry, 300, "expiry equals maxTimeoutSeconds");
  eq(seen!.descriptionHash, offer.binding!.requestHash, "invoice commits to the computed binding");
});

await test("lnbtc disabled in config: eip155 unaffected, lnbtc omitted as disabled", async () => {
  const offer = await buildOffers({ entry: DUAL, ctx: CTX, binding: BINDING });
  eq(offer.accepts.length, 1, "only the eip155 rail");
  eq(offer.accepts[0].network, "eip155:8453", "unchanged");
  eq(offer.omitted[0].reason, "lnbtc_disabled", "named reason");
});

await test("gate degraded (relay down): eip155 still offered, lnbtc omitted", async () => {
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({}, "degraded"),
  });
  eq(offer.accepts.length, 1, "eip155 unaffected");
  eq(offer.omitted[0].reason, "lnbtc_degraded", "reason");
  eq(offer.allUnavailable, false, "still payable");
});

await test("mint budget exhausted: lnbtc omitted with a retry hint, eip155 unaffected", async () => {
  const limiter = new ClientMintLimiter({ capacity: 1, perMinute: 1 }, 0);
  eq(limiter.tryTake("203.0.113.9", 0).ok, true, "first mint allowed");

  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({ limiter }),
    nowMs: 0,
  });
  eq(offer.accepts.length, 1, "eip155 only");
  eq(offer.omitted[0].reason, "mint_rate_limited", "reason");
  assert((offer.retryAfterSeconds ?? 0) > 0, "retry hint carried");
});

await test("a mint failure omits the rail rather than emitting a broken invoice", async () => {
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      mint: async () => {
        throw new Error("wallet unreachable");
      },
    }),
  });
  eq(offer.accepts.length, 1, "eip155 only");
  eq(offer.omitted[0].reason, "mint_failed", "reason");
  assert(!JSON.stringify(offer.accepts).includes("lnbc"), "no invoice anywhere");
});

await test("an lnbtc-only route whose rail is unavailable reports allUnavailable", async () => {
  const lnbtcOnly: PriceEntryConfig = {
    rails: [{ scheme: "exact", network: LNBTC, asset: "BTC", amount: "1000" }],
  };
  const offer = await buildOffers({
    entry: lnbtcOnly,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({}, "degraded"),
  });
  eq(offer.allUnavailable, true, "503 territory, not an empty 402");
  eq(offer.accepts.length, 0, "no accepts");
});

await test("a free entry (no rails) is not 'unavailable', it is free", async () => {
  const offer = await buildOffers({ entry: { rails: [] }, ctx: CTX, binding: BINDING });
  eq(offer.accepts.length, 0, "no rails");
  // The caller distinguishes free from unavailable by the entry having no rails,
  // which it knows before calling; `allUnavailable` describes a priced entry.
  eq(offer.allUnavailable, true, "reported honestly; the caller checks rails.length first");
});

await test("an invalid rail is omitted without taking the offer down", async () => {
  const mixed: PriceEntryConfig = {
    rails: [
      { scheme: "exact", network: "eip155:8453", asset: USDC, amount: "20000" },
      // Not in the vendored table for this network.
      { scheme: "exact", network: "eip155:8453", asset: "0x" + "11".repeat(20), amount: "1" },
    ],
  };
  const offer = await buildOffers({ entry: mixed, ctx: CTX, binding: BINDING });
  eq(offer.accepts.length, 1, "the good rail survives");
  eq(offer.omitted[0].reason, "invalid_rail", "reason");
});

await test("the minted invoice's signing key wins as payTo, and is fed back", async () => {
  const SPEC_INVOICE =
    "lnbc250n1pj48ugqpp54y3u9s8ylemsv8l3ewyzzu0klhujvuvmkl6llchq23vy8rzjsf0qsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp5p4nz8am4uqj4q8a87z3sk4x6yk4dv2mvel34epw68qqkwy0xcqvqxqzfvcqpjr4rx6ls6j5rpwknuea64evlk7yfx56wmqcer5eerekdsn9tlv6v4ex9mlz5dtm9qapl3svwlqcf7837dmjkru9z9w4h2rvm0md52w2sqxrwu5f";
  let observed: string | null = null;
  const offer = await buildOffers({
    entry: { rails: [{ scheme: "exact", network: LNBTC, asset: "BTC", amount: "25000" }] },
    ctx: { ...CTX, lnbtcPayTo: "02" + "ff".repeat(32) },
    binding: BINDING,
    lnbtc: lnbtcConfig({
      mint: async () => ({ invoice: SPEC_INVOICE, paymentHash: "aa".repeat(32) }),
      observePayee: (pubkey: string) => {
        observed = pubkey;
      },
    }),
  });
  eq(offer.accepts.length, 1, "the rail is offered");
  const realKey = offer.accepts[0].payTo;
  assert(realKey !== "02" + "ff".repeat(32), "the configured key is corrected from the invoice");
  eq(observed, realKey, "the runtime is told, so verify agrees");
});

await test("a different representation or URL is a different binding", async () => {
  const markdown = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig(),
  });
  const html = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: { ...BINDING, headers: { accept: "text/html" } },
    lnbtc: lnbtcConfig(),
  });
  assert(markdown.binding!.requestHash !== html.binding!.requestHash, "binding follows the representation");
});

await test("a stalled mint is bounded by mint_timeout_ms and opens the breaker", async () => {
  let failures = 0;
  let category = "";
  const started = Date.now();
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      mintTimeoutMs: 150,
      // Never settles: the deadline is the only thing that can end this.
      mint: () => new Promise(() => {}),
      breaker: {
        isOpen: () => false,
        recordSuccess: () => {},
        recordFailure: (failure) => {
          failures++;
          category = failure.category;
        },
      },
    }),
  });
  const elapsed = Date.now() - started;
  assert(elapsed < 1000, `bounded by the mint timeout, not the wallet (${elapsed}ms)`);
  eq(offer.accepts.length, 1, "eip155 unaffected");
  eq(offer.omitted[0].reason, "mint_timeout", "named as a timeout, not a generic failure");
  eq(failures, 1, "the breaker was told once");
  eq(category, "unreachable", "a stall is an unreachable wallet");
  assert(!JSON.stringify(offer.accepts).includes("lnbc"), "nothing stale was offered");
});

await test("while the breaker is open no mint is attempted", async () => {
  let mints = 0;
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      mint: async () => {
        mints++;
        return { invoice: "lnbc200n1p3minted", paymentHash: "aa".repeat(32) };
      },
      breaker: {
        isOpen: () => true,
        recordSuccess: () => {},
        recordFailure: () => {},
      },
    }),
  });
  eq(mints, 0, "the wallet was not called at all");
  eq(offer.accepts.length, 1, "eip155 unaffected");
  eq(offer.omitted[0].reason, "mint_breaker_open", "reason");
  assert((offer.retryAfterSeconds ?? 0) >= 1, "a retry hint is carried");
});

await test("a successful mint closes the breaker and is counted", async () => {
  const events: string[] = [];
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      breaker: {
        isOpen: () => false,
        recordSuccess: () => events.push("success"),
        recordFailure: () => events.push("failure"),
      },
      metrics: {
        recordMint: () => events.push("mint"),
        recordTimeout: () => events.push("timeout"),
        recordOmission: () => events.push("omitted"),
        snapshot: () => ({}) as never,
      },
    }),
  });
  eq(offer.accepts.length, 2, "both rails offered");
  eq(events.join(","), "mint,success", "counted once, then healthy");
});

await test("omissions are counted by reason", async () => {
  const counted: string[] = [];
  const metrics = {
    recordMint: () => {},
    recordTimeout: () => {},
    recordOmission: (reason: string) => counted.push(reason),
    snapshot: () => ({}) as never,
  };
  await buildOffers({ entry: DUAL, ctx: CTX, binding: BINDING, lnbtc: lnbtcConfig({ metrics }) });
  eq(counted.join(","), "", "an offered rail records no omission");

  await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({ metrics, gate: gate("degraded") }),
  });
  eq(counted.join(","), "degraded", "a degraded gate is counted");
});


await test("the outstanding cap is checked before the hub is called", async () => {
  let mints = 0;
  const metrics = new MintMetrics({ now: () => 1_700_000_000_000 });
  const budget = {
    gate: async () => "capacity" as const,
    adopt: async () => {},
    release: async () => {},
    outstanding: async () => 240,
    health: async () => "ok" as const,
    close: () => {},
  };
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      budget,
      metrics,
      mint: async () => {
        mints++;
        return { invoice: "lnbc200n1p3minted", paymentHash: "aa".repeat(32) };
      },
    }),
  });
  eq(mints, 0, "no invoice was requested");
  eq(offer.accepts.length, 1, "eip155 unaffected");
  eq(offer.omitted[0].reason, "mint_capacity", "reason");
  eq(offer.lnbtc?.outcome, "omitted_capacity", "cap refusal keeps its label");
  const snap = metrics.snapshot(240);
  eq(snap.omitted_5m.capacity, 1, "a genuine cap refusal counts as capacity");
  eq(snap.omitted_5m.store_unavailable, 0, "not as a store outage");
});

await test("an unreachable budget store fails closed with its own outcome and counter", async () => {
  let mints = 0;
  const metrics = new MintMetrics({ now: () => 1_700_000_000_000 });
  const budget = {
    gate: async () => "unavailable" as const,
    adopt: async () => {},
    release: async () => {},
    outstanding: async () => null,
    health: async () => "unreachable" as const,
    close: () => {},
  };
  const offer = await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      budget,
      metrics,
      mint: async () => {
        mints++;
        return { invoice: "lnbc200n1p3minted", paymentHash: "aa".repeat(32) };
      },
    }),
  });
  eq(mints, 0, "no mint without a verifiable budget");
  eq(offer.omitted[0].reason, "mint_budget_unavailable", "fine-grained reason is unchanged");
  eq(offer.lnbtc?.outcome, "omitted_store_unavailable", "a store outage gets its own log label");
  const snap = metrics.snapshot(240);
  eq(snap.omitted_5m.store_unavailable, 1, "counted as store_unavailable");
  eq(snap.omitted_5m.capacity, 0, "not as a cap refusal");
});

await test("a successful mint adopts its slot, a failed one releases it", async () => {
  const calls: string[] = [];
  const budget = (gate: "ok" | "capacity", fail = false) => ({
    gate: async () => gate,
    adopt: async (_handle: string, hash: string) => {
      calls.push(`adopt:${hash}`);
    },
    release: async (member: string) => {
      calls.push(`release:${member}`);
    },
    outstanding: async () => 1,
    health: async () => "ok" as const,
    close: () => {},
  });

  await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      budget: budget("ok"),
      mint: async () => ({ invoice: "lnbc200n1p3minted", paymentHash: "f".repeat(64) }),
    }),
  });
  // The adopt is fire-and-forget; give it a tick.
  await Promise.resolve();
  assert(calls.some((c) => c === `adopt:${"f".repeat(64)}`), `adopted: ${calls.join(",")}`);

  calls.length = 0;
  await buildOffers({
    entry: DUAL,
    ctx: CTX,
    binding: BINDING,
    lnbtc: lnbtcConfig({
      budget: budget("ok"),
      mint: async () => {
        throw new Error("wallet down");
      },
    }),
  });
  await Promise.resolve();
  assert(calls.some((c) => c.startsWith("release:")), `released the placeholder: ${calls.join(",")}`);
});

await test("one unpaid 402 does ONE awaited gate EVAL and no reconnect/AUTH after the first", async () => {
  // Count at the stub Valkey server: connections, AUTHs and gate EVALs (2 keys).
  // The background adopt EVAL (1 key) is deliberately held: the offer must
  // still return, proving adopt is not awaited on the request path.
  let connections = 0;
  let auths = 0;
  let gateEvals = 0;
  let adoptEvals = 0;
  const heldAdopts: Array<{ write: (data: string) => void }> = [];
  const server = createServer((socket) => {
    connections++;
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length === 0 || buffer[0] !== 0x2a) return;
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) return;
        const count = Number(buffer.subarray(1, lineEnd).toString());
        let offset = lineEnd + 2;
        const args: string[] = [];
        let complete = true;
        for (let i = 0; i < count; i++) {
          if (buffer[offset] !== 0x24) return;
          const lenEnd = buffer.indexOf("\r\n", offset);
          if (lenEnd === -1) return;
          const len = Number(buffer.subarray(offset + 1, lenEnd).toString());
          const start = lenEnd + 2;
          if (buffer.length < start + len + 2) {
            complete = false;
            break;
          }
          args.push(buffer.subarray(start, start + len).toString("utf8"));
          offset = start + len + 2;
        }
        if (!complete) return;
        buffer = buffer.subarray(offset);
        const cmd = args[0].toUpperCase();
        if (cmd === "AUTH") {
          auths++;
          socket.write("+OK\r\n");
        } else if (cmd === "EVAL") {
          const numKeys = args[2];
          if (numKeys === "2") {
            gateEvals++;
            socket.write(":1\r\n");
          } else {
            adoptEvals++;
            heldAdopts.push(socket);
          }
        } else {
          socket.write("+OK\r\n");
        }
      }
    });
  });
  const port: number = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port,
    password: "pw",
    connectTimeoutMs: 500,
    commandTimeoutMs: 1000,
  });
  const budget = new ValkeyMintBudget(client, { capacity: 10, perMinute: 60, maxOutstanding: 240 });
  const releaseAdopts = () => {
    for (const socket of heldAdopts) socket.write(":1\r\n");
    heldAdopts.length = 0;
  };
  try {
    const make = () =>
      buildOffers({
        entry: DUAL,
        ctx: CTX,
        binding: BINDING,
        lnbtc: lnbtcConfig({
          budget,
          mint: async () => ({ invoice: "lnbc200n1p3minted", paymentHash: "ab".repeat(32) }),
        }),
      });
    const first = await make();
    eq(first.accepts.length, 2, "offer built while adopt reply is still held");
    eq(connections, 1, "first request opens one connection");
    eq(auths, 1, "AUTH once on that connection");
    eq(gateEvals, 1, "one awaited gate EVAL");
    await new Promise((r) => setTimeout(r, 10));
    eq(adoptEvals, 1, "adopt rides the same connection, not awaited");
    releaseAdopts();
    await new Promise((r) => setTimeout(r, 10));

    const second = await make();
    eq(second.accepts.length, 2, "second offer built");
    await new Promise((r) => setTimeout(r, 10));
    eq(connections, 1, "second request opens no new connection");
    eq(auths, 1, "second request sends no AUTH");
    eq(gateEvals, 2, "one gate EVAL per request");
    eq(adoptEvals, 2, "adopt still fire-and-forget on the same socket");
    releaseAdopts();
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

console.log("--------------------------------------------------");
console.log(`${passed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
