/**
 * Mint counters: the five-minute window that /health reports.
 *
 * The two properties that matter are that a count survives the minute boundary
 * long enough to be useful, and that old minutes are dropped so a long-running
 * process cannot accumulate a counter per minute forever.
 *
 * Run with: bun run src/payment/lnbtc-metrics.test.ts
 */

import { MintMetrics } from "./lnbtc/metrics.ts";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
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

let clock = 1_700_000_000_000;
const metrics = new MintMetrics({ now: () => clock });

console.log("mdf-server mint metrics");
console.log("--------------------------------------------------");

test("counts mints, timeouts and omissions by reason", () => {
  metrics.recordMint();
  metrics.recordMint();
  metrics.recordTimeout();
  metrics.recordOmission("capacity");
  metrics.recordOmission("capacity");
  metrics.recordOmission("rate_limited");
  metrics.recordOmission("store_unavailable");
  const snap = metrics.snapshot(240);
  eq(snap.mints_5m, 2, "two mints");
  eq(snap.mint_timeouts_5m, 1, "one timeout");
  eq(snap.omitted_5m.timeout, 1, "a timeout is also an omission");
  eq(snap.omitted_5m.capacity, 2, "capacity");
  eq(snap.omitted_5m.rate_limited, 1, "rate limit");
  eq(snap.omitted_5m.store_unavailable, 1, "store unavailable is its own reason");
  eq(snap.max_outstanding, 240, "the ceiling is echoed so /health explains itself");
  eq(
    Object.keys(snap.omitted_5m).join(","),
    "timeout,capacity,rate_limited,degraded,error,store_unavailable",
    "existing keys keep their order; store_unavailable is appended"
  );
});

test("counts span the five-minute window and not longer", () => {
  clock += 4 * 60_000;
  metrics.recordMint();
  eq(metrics.snapshot(240).mints_5m, 3, "all five minutes still count");

  clock += 2 * 60_000; // the first minute has now aged out
  const snap = metrics.snapshot(240);
  eq(snap.mints_5m, 1, "only the recent minute remains");
  eq(snap.mint_timeouts_5m, 0, "so does its timeout");
  eq(snap.omitted_5m.capacity, 0, "and its omissions");
});

test("a snapshot is empty after the window has passed", () => {
  clock += 6 * 60_000;
  const snap = metrics.snapshot(240);
  eq(snap.mints_5m, 0, "nothing in the window");
  eq(snap.mint_timeouts_5m, 0, "no timeouts");
});

console.log("--------------------------------------------------");
console.log(`${passed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
