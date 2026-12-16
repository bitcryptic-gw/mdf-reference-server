/**
 * deploy/nwc-relay-filter.sh — the one step of the relay cutover that touches a
 * secret, so it is tested rather than trusted.
 *
 * The script rewrites an NWC URI in place to name exactly one relay. Everything
 * it must never do is asserted here: print the URI, lose its mode, or leave a
 * half-written file behind when it refuses.
 *
 * Run with: bun run src/deploy-nwc-relay-filter.test.ts
 */

import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
function assert(c: boolean, m: string) {
  if (!c) throw new Error(m);
}

const SCRIPT = join(import.meta.dir, "..", "deploy", "nwc-relay-filter.sh");
const PUBKEY = "ab".repeat(32);
const SECRET = "cd".repeat(32);

function uri(relays: string[], extra = ""): string {
  return `nostr+walletconnect://${PUBKEY}?${relays
    .map((r) => `relay=${r}`)
    .join("&")}&secret=${SECRET}${extra}`;
}

function fixture(content: string, mode = 0o640): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "nwc-filter-"));
  const file = join(dir, "nwc_uri");
  writeFileSync(file, content);
  chmodSync(file, mode);
  return { dir, file };
}

function run(file: string, relay: string): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync({
    cmd: [SCRIPT, file, relay],
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? -1,
    out: proc.stdout.toString().trim(),
    err: proc.stderr.toString().trim(),
  };
}

console.log("mdf-server deploy: nwc-relay-filter");
console.log("--------------------------------------------------");

await test("replaces two relays with exactly one, and keeps the secret", async () => {
  const { file } = fixture(
    uri(["wss%3A%2F%2Frelay.getalby.com", "wss%3A%2F%2Frelay2.getalby.com"], "&lud16=pay%40example.com")
  );
  const result = run(file, "ws://mdf-relay-syd:7777");
  eq(result.code, 0, "exit code");
  eq(result.out, "1", "reports the resulting relay count");
  assert(!result.out.includes(SECRET) && !result.err.includes(SECRET), "the secret is never printed");

  const written = readFileSync(file, "utf8").trim();
  eq(written.split("relay=").length - 1, 1, "exactly one relay parameter");
  assert(written.includes("relay=ws://mdf-relay-syd:7777"), "the replacement relay is named");
  assert(written.includes(`secret=${SECRET}`), "the secret survives");
  assert(written.includes("lud16="), "other parameters survive");
  assert(!written.includes("getalby"), "the old relays are gone");
});

await test("preserves the file mode", async () => {
  const { file } = fixture(uri(["wss%3A%2F%2Frelay.getalby.com"]), 0o640);
  eq(run(file, "ws://r:7777").code, 0, "succeeded");
  eq(statSync(file).mode & 0o777, 0o640, "mode 640 preserved");
});

await test("refuses a non-NWC file and leaves it untouched", async () => {
  const original = "not-a-uri\n";
  const { file } = fixture(original);
  const result = run(file, "ws://r:7777");
  eq(result.code, 1, "exit 1");
  eq(readFileSync(file, "utf8"), original, "untouched");
});

await test("refuses a URI with no relay to replace", async () => {
  const original = `nostr+walletconnect://${PUBKEY}?secret=${SECRET}\n`;
  const { file } = fixture(original);
  const result = run(file, "ws://r:7777");
  eq(result.code, 1, "exit 1");
  eq(readFileSync(file, "utf8"), original, "untouched");
});

await test("refuses a malformed secret", async () => {
  const original = `nostr+walletconnect://${PUBKEY}?relay=wss%3A%2F%2Fr&secret=short\n`;
  const { file } = fixture(original);
  eq(run(file, "ws://r:7777").code, 1, "exit 1");
  eq(readFileSync(file, "utf8"), original, "untouched");
});

await test("refuses a relay URL that could smuggle a second parameter", async () => {
  const original = uri(["wss%3A%2F%2Frelay.getalby.com"]) + "\n";
  for (const bad of ["ws://r:7777&relay=ws://x", "https://relay.example", "ws://r/%2e%2e", "ws://r:7777?x=1"]) {
    const { file } = fixture(original);
    eq(run(file, bad).code, 1, `refused: ${bad}`);
    eq(readFileSync(file, "utf8"), original, `untouched for ${bad}`);
  }
});

await test("refuses a missing file, and bad usage", async () => {
  const result = run("/nonexistent/nwc_uri", "ws://r:7777");
  eq(result.code, 1, "missing file");
  const usage = Bun.spawnSync({ cmd: [SCRIPT], stdout: "pipe", stderr: "pipe" });
  eq(usage.exitCode, 2, "usage is exit 2");
});

console.log("--------------------------------------------------");
console.log(`${passed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
