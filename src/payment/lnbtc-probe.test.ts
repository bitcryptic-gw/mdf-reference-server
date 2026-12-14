/**
 * The breaker probe: recovery is proven by a mint, not by `get_info`.
 *
 * The failure this guards against is the one that made the breaker necessary in
 * the first place — a wallet that answers `get_info` while its invoice path is
 * stalled. If the probe closed on `get_info`, every recovery would last exactly
 * one request.
 *
 * Run with: bun run src/payment/lnbtc-probe.test.ts
 */

import { probeNwcAndMint } from "./lnbtc/probe.ts";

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

function eq(a: unknown, b: unknown, m: string) {
  if (a !== b) throw new Error(`${m}\n    expected: ${JSON.stringify(b)}\n    actual:   ${JSON.stringify(a)}`);
}

const PROBE_HASH = "ab".repeat(32);

function client(over: {
  info?: "pass" | "unreachable" | "bad_credential";
  mint?: "ok" | "stall" | "throw";
  onMint?: () => void;
}) {
  return {
    async getInfo() {
      if (over.info === "unreachable") throw new Error("relay closed the connection");
      if (over.info === "bad_credential") return { methods: ["make_invoice", "pay_invoice"], pubkey: "02" + "ab".repeat(32) };
      return { methods: ["make_invoice", "get_info"], pubkey: "02" + "ab".repeat(32) };
    },
    async makeInvoice() {
      over.onMint?.();
      if (over.mint === "stall") return new Promise<never>(() => {});
      if (over.mint === "throw") throw new Error("wallet refused make_invoice");
      return { invoice: "lnbc10n1pprobe", paymentHash: "cd".repeat(32) };
    },
  };
}

console.log("mdf-server lnbtc probe");
console.log("--------------------------------------------------");

await test("a wallet that answers get_info and mints is healthy", async () => {
  const result = await probeNwcAndMint({
    client: client({}),
    mintTimeoutMs: 1000,
    expirySeconds: 300,
    descriptionHash: PROBE_HASH,
  });
  eq(result.check.status, "pass", "get_info passed");
  eq(result.failure, null, "no failure");
});

await test("a wallet that answers get_info but stalls on minting is NOT healthy", async () => {
  let mints = 0;
  const started = Date.now();
  const result = await probeNwcAndMint({
    client: client({ mint: "stall", onMint: () => mints++ }),
    mintTimeoutMs: 150,
    expirySeconds: 300,
    descriptionHash: PROBE_HASH,
  });
  const elapsed = Date.now() - started;
  eq(result.check.status, "pass", "get_info is still happy — that is the trap");
  eq(result.failure?.category, "unreachable", "the mint is what failed");
  eq(mints, 1, "exactly one probe invoice was attempted");
  if (!String(result.failure?.upstreamMessage).includes("150 ms")) {
    throw new Error(`the message names the bound: ${result.failure?.upstreamMessage}`);
  }
  if (elapsed >= 2000) throw new Error(`probe bounded by mint_timeout_ms (${elapsed}ms)`);
});

await test("an unreachable wallet fails on get_info and never mints", async () => {
  let mints = 0;
  const result = await probeNwcAndMint({
    client: client({ info: "unreachable", onMint: () => mints++ }),
    mintTimeoutMs: 1000,
    expirySeconds: 300,
    descriptionHash: PROBE_HASH,
  });
  eq(result.check.status, "unreachable", "category");
  eq(result.failure?.category, "unreachable", "failure");
  eq(mints, 0, "no invoice was created for an unreachable wallet");
});

await test("a credential that can spend is an auth failure, never a mint", async () => {
  let mints = 0;
  const result = await probeNwcAndMint({
    client: client({ info: "bad_credential", onMint: () => mints++ }),
    mintTimeoutMs: 1000,
    expirySeconds: 300,
    descriptionHash: PROBE_HASH,
  });
  eq(result.check.status, "bad_credential", "category");
  eq(result.failure?.category, "auth", "failure category");
  eq(mints, 0, "no invoice");
});

console.log("--------------------------------------------------");
console.log(`${passed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
