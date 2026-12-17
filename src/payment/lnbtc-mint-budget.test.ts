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
 *    skipped when it is not. That is the only way to prove the combined gate is
 *    atomic, that the two instances add up to one ceiling, that expired
 *    reservations are pruned rather than counted, and that 0.3.1's TAKE/RESERVE
 *    scripts and the 0.3.2 gate share one store correctly during a rolling deploy.
 *
 * Run with: bun run src/payment/lnbtc-mint-budget.test.ts
 */

import { createServer, type Server } from "node:net";
import { spawn, type Subprocess } from "bun";
import { MemoryMintBudget, ValkeyMintBudget, MINT_BUDGET_KEY, MINT_OUTSTANDING_KEY } from "./lnbtc/mint-budget.ts";
import { PooledValkeyClient } from "./lnbtc/pooled-valkey.ts";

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
  eq(await budget.gate("h1", Date.now() + 60_000), "ok", "1");
  eq(await budget.gate("h2", Date.now() + 60_000), "ok", "2");
  eq(await budget.gate("h3", Date.now() + 60_000), "ok", "3");
  eq(await budget.gate("h4", Date.now() + 60_000), "limited", "burst spent");
});

await test("the in-memory cap counts live reservations only", async () => {
  let now = 1_000_000;
  const budget = new MemoryMintBudget({
    capacity: 100,
    perMinute: 60,
    maxOutstanding: 2,
    now: () => now,
  });
  eq(await budget.gate("h1", now + 300_000), "ok", "first");
  eq(await budget.gate("h2", now + 300_000), "ok", "second");
  eq(await budget.gate("h3", now + 300_000), "capacity", "third refused");
  eq(await budget.outstanding(), 2, "two live");
  now += 400_000;
  eq(await budget.outstanding(), 0, "expired reservations are not counted");
  eq(await budget.gate("h4", now + 300_000), "ok", "capacity frees up");
});

await test("the in-memory cap refusal does not consume a budget token", async () => {
  let now = 1_000_000;
  const budget = new MemoryMintBudget({
    capacity: 2,
    perMinute: 1,
    maxOutstanding: 1,
    now: () => now,
  });
  eq(await budget.gate("h1", now + 300_000), "ok", "token 1 + slot 1");
  eq(await budget.gate("h2", now + 300_000), "capacity", "cap full — no token spent");
  await budget.release("h1");
  eq(await budget.gate("h3", now + 300_000), "ok", "the untouched token is still there");
  eq(await budget.gate("h4", now + 300_000), "limited", "now the bucket is empty");
});

await test("adopt renames a slot to its payment hash, release frees it", async () => {
  const budget = new MemoryMintBudget({ capacity: 10, perMinute: 60, maxOutstanding: 5 });
  await budget.gate("handle", Date.now() + 300_000);
  await budget.adopt("handle", "hash");
  eq(await budget.outstanding(), 1, "still one slot");
  await budget.release("hash");
  eq(await budget.outstanding(), 0, "released by payment hash");
});

// ---------------------------------------------------------------------------
// Fail closed over a socket
// ---------------------------------------------------------------------------

function pooled(port: number, commandTimeoutMs = 300): PooledValkeyClient {
  return new PooledValkeyClient({
    host: "127.0.0.1",
    port,
    connectTimeoutMs: commandTimeoutMs,
    commandTimeoutMs,
    reconnectBaseMs: 50,
    reconnectMaxMs: 100,
  });
}

await test("an unreachable store means no mint, not an open gate", async () => {
  const client = pooled(1);
  try {
    const budget = new ValkeyMintBudget(client, { capacity: 10, perMinute: 60, maxOutstanding: 10 });
    eq(await budget.gate("h", Date.now() + 60_000), "unavailable", "gate unavailable");
    eq(await budget.outstanding(), null, "count unknown, not zero");
    eq(await budget.health(), "unreachable", "health says unreachable");
  } finally {
    client.close();
  }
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

await test("a store that errors on the gate script is an omission, never an allow", async () => {
  const fake = await errorServer();
  const client = pooled(fake.port, 500);
  try {
    const budget = new ValkeyMintBudget(client, { capacity: 10, perMinute: 60, maxOutstanding: 10 });
    eq(await budget.gate("h", Date.now() + 60_000), "unavailable", "error reply is unavailable");
    eq(await budget.outstanding(), null, "count unknown");
    const evalCall = fake.commands.find((c) => c[0].toUpperCase() === "EVAL");
    eq(evalCall?.[2], "2", "the gate script takes both keys");
    eq(evalCall?.[3], MINT_BUDGET_KEY, "the global bucket key is mdf:-namespaced");
    eq(evalCall?.[4], MINT_OUTSTANDING_KEY, "the outstanding key is mdf:-namespaced");
  } finally {
    client.close();
    await fake.close();
  }
});

await test("the outstanding key is namespaced under mdf:", async () => {
  const fake = await errorServer();
  const client = pooled(fake.port, 500);
  try {
    const budget = new ValkeyMintBudget(client, { capacity: 10, perMinute: 60, maxOutstanding: 10 });
    await budget.gate("h", Date.now() + 60_000);
    await budget.release("h");
    const args = fake.commands.flat();
    if (!args.includes(MINT_OUTSTANDING_KEY) || !args.includes(MINT_BUDGET_KEY)) {
      throw new Error(`gate/release did not use the mdf: keys: ${args.filter((a) => a.startsWith("mdf:")).join(", ")}`);
    }
  } finally {
    client.close();
    await fake.close();
  }
});

// ---------------------------------------------------------------------------
// The Lua, against a real server
// ---------------------------------------------------------------------------

/**
 * Verbatim 0.3.1 scripts, kept here only to prove mixed-version compatibility:
 * during a rolling deploy one host runs 0.3.1 (TAKE then RESERVE) and the other
 * 0.3.2 (gate) against the same keys.
 */
const LEGACY_TAKE_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local perMinute = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end
if now < ts then ts = now end
tokens = math.min(capacity, tokens + (now - ts) * perMinute / 60000)
local took = 0
if tokens >= 1 then
  tokens = tokens - 1
  took = 1
end
redis.call('HSET', key, 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', key, ttl)
return took
`;

const LEGACY_RESERVE_SCRIPT = `
local key = KEYS[1]
local cap = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local count = redis.call('ZCARD', key)
if count >= cap then
  return 0
end
redis.call('ZADD', key, ARGV[4], ARGV[3])
redis.call('PEXPIRE', key, ARGV[5])
return 1
`;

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
  const clients: PooledValkeyClient[] = [];
  const newClient = () => {
    const c = new PooledValkeyClient({ host: "127.0.0.1", port, connectTimeoutMs: 1000, commandTimeoutMs: 1000 });
    clients.push(c);
    return c;
  };
  const control = newClient();
  for (let i = 0; i < 50; i++) {
    if ((await control.ping()) === "ok") break;
    await sleep(100);
  }

  /** Each case starts from an empty store: the keys are deliberately fixed. */
  const reset = async () => {
    await control.run(["FLUSHDB"]);
  };

  const make = (capacity: number, perMinute: number, maxOutstanding: number) =>
    new ValkeyMintBudget(newClient(), { capacity, perMinute, maxOutstanding });

  const legacyTake = async (client: PooledValkeyClient, capacity: number, perMinute: number) => {
    const now = Date.now();
    const ttl = Math.max(60_000, Math.ceil((capacity / perMinute) * 60_000 * 2));
    const r = await client.run([
      "EVAL",
      LEGACY_TAKE_SCRIPT,
      "1",
      MINT_BUDGET_KEY,
      String(capacity),
      String(perMinute),
      String(now),
      String(ttl),
    ]);
    return r.kind === "integer" ? (r.value === "1" ? "ok" : "limited") : "unavailable";
  };
  const legacyReserve = async (client: PooledValkeyClient, cap: number, handle: string, expiresAt: number) => {
    const now = Date.now();
    const ttl = Math.max(60_000, Math.ceil((expiresAt - now) * 2));
    const r = await client.run([
      "EVAL",
      LEGACY_RESERVE_SCRIPT,
      "1",
      MINT_OUTSTANDING_KEY,
      String(cap),
      String(now),
      handle,
      String(expiresAt),
      String(ttl),
    ]);
    return r.kind === "integer" ? (r.value === "1" ? "ok" : "capacity") : "unavailable";
  };

  try {
    await test("a real store: the burst is exact and the refusal is atomic", async () => {
      await reset();
      const budget = make(3, 60, 100);
      const now = Date.now();
      eq(await budget.gate("h1", now + 60_000), "ok", "1");
      eq(await budget.gate("h2", now + 60_000), "ok", "2");
      eq(await budget.gate("h3", now + 60_000), "ok", "3");
      eq(await budget.gate("h4", now + 60_000), "limited", "burst spent");
    });

    await test("a real store: two instances share one ceiling", async () => {
      await reset();
      const a = make(2, 1, 100); // 1/min: effectively no refill during the test
      const b = make(2, 1, 100);
      const now = Date.now();
      eq(await a.gate("a1", now + 60_000), "ok", "a takes one");
      eq(await b.gate("b1", now + 60_000), "ok", "b takes the other");
      eq(await a.gate("a2", now + 60_000), "limited", "a is out");
      eq(await b.gate("b2", now + 60_000), "limited", "b is out too — the ceiling is shared");
    });

    await test("a real store: the cap, adopt and release", async () => {
      await reset();
      const budget = make(100, 60, 2);
      const now = Date.now();
      eq(await budget.gate("h1", now + 300_000), "ok", "1");
      eq(await budget.gate("h2", now + 300_000), "ok", "2");
      eq(await budget.gate("h3", now + 300_000), "capacity", "3 refused");
      eq(await budget.outstanding(), 2, "two live");
      await budget.adopt("h1", "hash1");
      await budget.release("hash1");
      eq(await budget.outstanding(), 1, "the adopted slot was freed by its payment hash");
      eq(await budget.gate("h4", now + 300_000), "ok", "capacity freed");
    });

    await test("a real store: capacity refusal does not consume a token", async () => {
      await reset();
      const budget = make(2, 1, 1);
      const now = Date.now();
      eq(await budget.gate("h1", now + 300_000), "ok", "token 1 + slot 1");
      eq(await budget.gate("h2", now + 300_000), "capacity", "cap full — no token spent");
      eq(await budget.outstanding(), 1, "only h1 is reserved");
      await budget.release("h1");
      eq(await budget.gate("h3", now + 300_000), "ok", "the untouched token is still there");
      eq(await budget.gate("h4", now + 300_000), "limited", "now the bucket is empty");
    });

    await test("a real store: reservations expired by score are pruned, not counted", async () => {
      await reset();
      const budget = make(100, 60, 2);
      const past = Date.now() - 1000;
      eq(await budget.gate("old1", past), "ok", "reserve an already-expired slot");
      eq(await budget.gate("old2", past), "ok", "another");
      eq(await budget.gate("new", Date.now() + 60_000), "ok", "the prune makes room");
      eq(await budget.outstanding(), 1, "only the live one remains");
    });

    await test("a real store: the global bucket refills with time", async () => {
      await reset();
      const budget = make(1, 600, 100); // 10 per second
      const now = Date.now();
      eq(await budget.gate("h1", now + 60_000), "ok", "the burst");
      eq(await budget.gate("h2", now + 60_000), "limited", "spent");
      await sleep(250);
      eq(await budget.gate("h3", now + 60_000), "ok", "a quarter second is enough at 10/s");
    });

    await test("mixed versions: 0.3.1 TAKE/RESERVE and the 0.3.2 gate share one budget and cap", async () => {
      await reset();
      const newBudget = make(3, 1, 1);
      const legacyClient = newClient();
      const now = Date.now();
      // 0.3.1 spends tokens and reserves a slot via its two scripts.
      eq(await legacyTake(legacyClient, 3, 1), "ok", "legacy take 1");
      eq(await legacyReserve(legacyClient, 1, "legacy-1", now + 300_000), "ok", "legacy reserve");
      // 0.3.2 sees the same token count and the same cap, and does not spend on capacity.
      eq(await newBudget.gate("new-1", now + 300_000), "capacity", "new gate sees the legacy slot");
      eq(await newBudget.outstanding(), 1, "and the same outstanding count");
      await newBudget.release("legacy-1");
      eq(await newBudget.gate("new-2", now + 300_000), "ok", "new gate takes a token and slot");
      // Both scripts draw from the same global bucket (capacity 3 -> two spent before
      // new-2? legacy took 1, new-2 left 2; legacy take 2 consumes the rest).
      eq(await legacyTake(legacyClient, 3, 1), "ok", "legacy take 2");
      eq(await newBudget.gate("new-3", now + 300_000), "limited", "new gate sees the bucket empty");
      // And a new-gate reservation blocks the legacy RESERVE script.
      await reset();
      eq(await newBudget.gate("new-a", now + 300_000), "ok", "new gate reserves");
      eq(await legacyReserve(legacyClient, 1, "legacy-2", now + 300_000), "capacity", "legacy reserve sees it");
    });
  } finally {
    for (const c of clients) c.close();
    server.kill();
    await server.exited;
  }
}

console.log("--------------------------------------------------");
console.log(`${passed + skipped} tests: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);
