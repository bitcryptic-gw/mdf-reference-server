/**
 * The shared mint budget and outstanding-invoice cap.
 *
 * Three layers, because each can fail in a different way:
 *
 *  - the **memory** implementation, which is the single-instance fallback and
 *    the shape every test double mirrors;
 *  - **fail closed** over a socket: an unreachable store and an error reply both
 *    mean "no mint", never "allow";
 *  - the **Lua itself**, against a real `valkey-server` when one is on PATH,
 *    skipped when it is not. That is the only way to prove the scripts are
 *    atomic, that the two instances add up to one ceiling, and that expired
 *    reservations are pruned rather than counted.
 *
 * Run with: bun run src/payment/lnbtc-mint-budget.test.ts
 */

import { createServer, type Server } from "node:net";
import { spawn, type Subprocess } from "bun";
import { MemoryMintBudget, ValkeyMintBudget, MINT_BUDGET_KEY, MINT_OUTSTANDING_KEY } from "./lnbtc/mint-budget.ts";
import { ValkeyClient } from "./lnbtc/valkey.ts";

let passed = 0;
let failed = 0;
let skipped = 0;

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log("mdf-server mint budget");
console.log("--------------------------------------------------");

// ---------------------------------------------------------------------------
// Memory implementation
// ---------------------------------------------------------------------------

await test("the in-memory budget allows a burst, then refuses", async () => {
  const budget = new MemoryMintBudget({ capacity: 3, perMinute: 60, maxOutstanding: 10 });
  eq(await budget.takeGlobal(), "ok", "1");
  eq(await budget.takeGlobal(), "ok", "2");
  eq(await budget.takeGlobal(), "ok", "3");
  eq(await budget.takeGlobal(), "limited", "burst spent");
});

await test("the in-memory cap counts live reservations only", async () => {
  let now = 1_000_000;
  const budget = new MemoryMintBudget({
    capacity: 100,
    perMinute: 60,
    maxOutstanding: 2,
    now: () => now,
  });
  eq(await budget.reserve("h1", now + 300_000), "ok", "first");
  eq(await budget.reserve("h2", now + 300_000), "ok", "second");
  eq(await budget.reserve("h3", now + 300_000), "capacity", "third refused");
  eq(await budget.outstanding(), 2, "two live");
  now += 400_000;
  eq(await budget.outstanding(), 0, "expired reservations are not counted");
  eq(await budget.reserve("h4", now + 300_000), "ok", "capacity frees up");
});

await test("adopt renames a slot to its payment hash, release frees it", async () => {
  const budget = new MemoryMintBudget({ capacity: 10, perMinute: 60, maxOutstanding: 5 });
  await budget.reserve("handle", Date.now() + 300_000);
  await budget.adopt("handle", "hash");
  eq(await budget.outstanding(), 1, "still one slot");
  await budget.release("hash");
  eq(await budget.outstanding(), 0, "released by payment hash");
});

// ---------------------------------------------------------------------------
// Fail closed over a socket
// ---------------------------------------------------------------------------

await test("an unreachable store means no mint, not an open gate", async () => {
  const budget = new ValkeyMintBudget(
    new ValkeyClient({ host: "127.0.0.1", port: 1, connectTimeoutMs: 300, commandTimeoutMs: 300 }),
    { capacity: 10, perMinute: 60, maxOutstanding: 10 }
  );
  eq(await budget.takeGlobal(), "unavailable", "global budget unavailable");
  eq(await budget.reserve("h", Date.now() + 60_000), "unavailable", "cap unavailable");
  eq(await budget.outstanding(), null, "count unknown, not zero");
  eq(await budget.health(), "unreachable", "health says unreachable");
});

/** A socket that answers every command with a RESP error, authenticated. */
function errorServer(): Promise<{ port: number; commands: string[][]; close: () => Promise<void> }> {
  const commands: string[][] = [];
  const server: Server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = readCommand(buffer);
        if (!parsed) return;
        buffer = parsed.rest;
        commands.push(parsed.args);
        const cmd = parsed.args[0].toUpperCase();
        if (cmd === "AUTH") socket.write("+OK\r\n");
        else socket.write("-ERR script failed\r\n");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        commands,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function readCommand(buffer: Buffer): { args: string[]; rest: Buffer } | null {
  if (buffer.length === 0 || buffer[0] !== 0x2a) return null;
  const lineEnd = buffer.indexOf("\r\n");
  if (lineEnd === -1) return null;
  const count = Number(buffer.subarray(1, lineEnd).toString());
  let offset = lineEnd + 2;
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    if (buffer[offset] !== 0x24) return null;
    const lenEnd = buffer.indexOf("\r\n", offset);
    if (lenEnd === -1) return null;
    const len = Number(buffer.subarray(offset + 1, lenEnd).toString());
    const start = lenEnd + 2;
    if (buffer.length < start + len + 2) return null;
    args.push(buffer.subarray(start, start + len).toString("utf8"));
    offset = start + len + 2;
  }
  return { args, rest: buffer.subarray(offset) };
}

await test("a store that errors on the script is an omission, never an allow", async () => {
  const fake = await errorServer();
  try {
    const budget = new ValkeyMintBudget(
      new ValkeyClient({ host: "127.0.0.1", port: fake.port, connectTimeoutMs: 500, commandTimeoutMs: 500 }),
      { capacity: 10, perMinute: 60, maxOutstanding: 10 }
    );
    eq(await budget.takeGlobal(), "unavailable", "error reply is unavailable");
    eq(await budget.reserve("h", Date.now() + 60_000), "unavailable", "same for the cap");
    eq(await budget.outstanding(), null, "count unknown");
    const evalCall = fake.commands.find((c) => c[0].toUpperCase() === "EVAL");
    eq(evalCall?.[3], MINT_BUDGET_KEY, "the global bucket key is mdf:-namespaced");
  } finally {
    await fake.close();
  }
});

await test("the outstanding key is namespaced under mdf:", async () => {
  const fake = await errorServer();
  try {
    const budget = new ValkeyMintBudget(
      new ValkeyClient({ host: "127.0.0.1", port: fake.port, connectTimeoutMs: 500, commandTimeoutMs: 500 }),
      { capacity: 10, perMinute: 60, maxOutstanding: 10 }
    );
    const now = Date.now();
    await budget.reserve("h", now + 60_000);
    await budget.release("h");
    const keys = fake.commands.map((c) => c[3]).filter(Boolean);
    if (!keys.includes(MINT_OUTSTANDING_KEY)) {
      throw new Error(`reserve/release used ${keys.join(", ")}; expected ${MINT_OUTSTANDING_KEY}`);
    }
  } finally {
    await fake.close();
  }
});

// ---------------------------------------------------------------------------
// The Lua, against a real server
// ---------------------------------------------------------------------------

const valkeyBinary = Bun.which("valkey-server");
if (!valkeyBinary) {
  console.log("  – skipped: valkey-server not on PATH (the Lua scripts are exercised in live acceptance)");
  skipped++;
} else {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const server: Subprocess = spawn({
    cmd: [valkeyBinary, "--port", String(port), "--save", "", "--appendonly", "no", "--bind", "127.0.0.1"],
    stdout: "ignore",
    stderr: "ignore",
  });
  const client = new ValkeyClient({ host: "127.0.0.1", port, connectTimeoutMs: 1000, commandTimeoutMs: 1000 });
  for (let i = 0; i < 50; i++) {
    if ((await client.ping()) === "ok") break;
    await sleep(100);
  }

  /** Each case starts from an empty store: the keys are deliberately fixed. */
  const reset = async () => {
    await client.run(["FLUSHDB"]);
  };

  const make = (capacity: number, perMinute: number, maxOutstanding: number) =>
    new ValkeyMintBudget(new ValkeyClient({ host: "127.0.0.1", port }), {
      capacity,
      perMinute,
      maxOutstanding,
    });

  try {
    await test("a real store: the burst is exact and the refusal is atomic", async () => {
      await reset();
      const budget = make(3, 60, 100);
      eq(await budget.takeGlobal(), "ok", "1");
      eq(await budget.takeGlobal(), "ok", "2");
      eq(await budget.takeGlobal(), "ok", "3");
      eq(await budget.takeGlobal(), "limited", "burst spent");
    });

    await test("a real store: two instances share one ceiling", async () => {
      await reset();
      const a = make(2, 1, 100); // 1/min: effectively no refill during the test
      const b = make(2, 1, 100);
      eq(await a.takeGlobal(), "ok", "a takes one");
      eq(await b.takeGlobal(), "ok", "b takes the other");
      eq(await a.takeGlobal(), "limited", "a is out");
      eq(await b.takeGlobal(), "limited", "b is out too — the ceiling is shared");
    });

    await test("a real store: the cap, adopt and release", async () => {
      await reset();
      const budget = make(100, 60, 2);
      const now = Date.now();
      eq(await budget.reserve("h1", now + 300_000), "ok", "1");
      eq(await budget.reserve("h2", now + 300_000), "ok", "2");
      eq(await budget.reserve("h3", now + 300_000), "capacity", "3 refused");
      eq(await budget.outstanding(), 2, "two live");
      await budget.adopt("h1", "hash1");
      await budget.release("hash1");
      eq(await budget.outstanding(), 1, "the adopted slot was freed by its payment hash");
      eq(await budget.reserve("h4", now + 300_000), "ok", "capacity freed");
    });

    await test("a real store: reservations expired by score are pruned, not counted", async () => {
      await reset();
      const budget = make(100, 60, 2);
      const past = Date.now() - 1000;
      eq(await budget.reserve("old1", past), "ok", "reserve an already-expired slot");
      eq(await budget.reserve("old2", past), "ok", "another");
      eq(await budget.reserve("new", Date.now() + 60_000), "ok", "the prune makes room");
      eq(await budget.outstanding(), 1, "only the live one remains");
    });

    await test("a real store: the global bucket refills with time", async () => {
      await reset();
      const budget = make(1, 600, 100); // 10 per second
      eq(await budget.takeGlobal(), "ok", "the burst");
      eq(await budget.takeGlobal(), "limited", "spent");
      await sleep(250);
      eq(await budget.takeGlobal(), "ok", "a quarter second is enough at 10/s");
    });
  } finally {
    server.kill();
    await server.exited;
  }
}

console.log("--------------------------------------------------");
console.log(`${passed + skipped} tests: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);
