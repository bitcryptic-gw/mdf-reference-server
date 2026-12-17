/**
 * Pooled, pipelined Valkey client — the mint gate's connection to the shared
 * budget/cap store.
 *
 * A stub RESP server injects every failure mode the production client must
 * survive, and the real `valkey-server` section (when one is on PATH) proves
 * the happy path against the actual protocol.
 *
 * Run with: bun run src/payment/lnbtc-pooled-valkey.test.ts
 */

import { createServer, type Server, type Socket } from "node:net";
import { spawn, type Subprocess } from "bun";
import { PooledValkeyClient } from "./lnbtc/pooled-valkey.ts";
import { ValkeyMintBudget } from "./lnbtc/mint-budget.ts";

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

interface StubOptions {
  auth?: "ok" | "wrongpass" | "hold";
  onCommand?: (socket: Socket, args: string[], state: StubState) => void;
}

interface StubState {
  connections: number;
  auths: number;
  commands: string[][];
  sockets: Set<Socket>;
}

interface StubServer {
  port: number;
  state: StubState;
  write: (socket: Socket, data: string) => void;
  close: () => Promise<void>;
  dropAll: () => void;
}

function startStub(options: StubOptions = {}): Promise<StubServer> {
  const state: StubState = {
    connections: 0,
    auths: 0,
    commands: [],
    sockets: new Set(),
  };
  const server: Server = createServer((socket) => {
    state.connections++;
    state.sockets.add(socket);
    socket.on("close", () => state.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = readCommand(buffer);
        if (!parsed) return;
        buffer = parsed.rest;
        state.commands.push(parsed.args);
        const cmd = parsed.args[0].toUpperCase();
        if (cmd === "AUTH") {
          state.auths++;
          if (options.auth === "hold") continue;
          if (options.auth === "wrongpass") {
            socket.write("-WRONGPASS invalid username-password pair or user is disabled.\r\n");
          } else {
            socket.write("+OK\r\n");
          }
          continue;
        }
        if (options.onCommand) {
          options.onCommand(socket, parsed.args, state);
        } else if (cmd === "PING") {
          socket.write("+PONG\r\n");
        } else if (cmd === "ECHO") {
          const value = parsed.args[1] ?? "";
          socket.write(`$${Buffer.byteLength(value)}\r\n${value}\r\n`);
        } else {
          socket.write(":1\r\n");
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        port,
        state,
        write: (socket, data) => socket.write(data),
        close: () =>
          new Promise<void>((resolveClose) => {
            for (const socket of state.sockets) socket.destroy();
            server.close(() => resolveClose());
          }),
        dropAll: () => {
          for (const socket of state.sockets) socket.destroy();
        },
      });
    });
  });
}

console.log("mdf-server pooled Valkey client");
console.log("--------------------------------------------------");

await test("connects once, AUTHs once, and pipelines replies in order", async () => {
  let held = false;
  const pending: string[] = [];
  const stub = await startStub({
    onCommand(socket, args) {
      const cmd = args[0].toUpperCase();
      if (cmd === "HOLD") {
        pending.push(args[1] ?? "");
        return;
      }
      if (cmd === "PING") socket.write("+PONG\r\n");
    },
  });
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "test-pw",
    connectTimeoutMs: 500,
    commandTimeoutMs: 500,
  });
  try {
    eq((await client.run(["PING"])).value, "PONG", "warm-up");
    eq(stub.state.connections, 1, "one connection");
    eq(stub.state.auths, 1, "one AUTH");

    const p1 = client.run(["HOLD", "a"]);
    const p2 = client.run(["HOLD", "b"]);
    const p3 = client.run(["HOLD", "c"]);
    await sleep(20);
    eq(pending.join(","), "a,b,c", "three pipelined commands arrived");
    const socket = [...stub.state.sockets][0];
    // Several replies in one chunk, in FIFO order.
    socket.write("$1\r\na\r\n$1\r\nb\r\n$1\r\nc\r\n");
    eq((await p1).value, "a", "first reply");
    eq((await p2).value, "b", "second reply");
    eq((await p3).value, "c", "third reply");

    // A reply split across chunks is reassembled.
    const split = client.run(["ECHO", "hello"]);
    await sleep(10);
    const sock2 = [...stub.state.sockets][0];
    sock2.write("$5\r\nhe");
    await sleep(10);
    sock2.write("llo\r\n");
    eq((await split).value, "hello", "split reply");
    eq(stub.state.connections, 1, "still one connection");
    eq(stub.state.auths, 1, "still one AUTH");
    eq(held, false, "no hold");
  } finally {
    client.close();
    await stub.close();
  }
});

await test("WRONGPASS reports auth, fails closed, and backs off without leaking the password", async () => {
  const stub = await startStub({ auth: "wrongpass" });
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "do-not-print-this-password",
    connectTimeoutMs: 500,
    commandTimeoutMs: 500,
    reconnectBaseMs: 60,
    reconnectMaxMs: 120,
  });
  try {
    eq(await client.ping(), "auth", "health says auth");
    eq(stub.state.connections, 1, "first attempt");
    const budget = new ValkeyMintBudget(client, { capacity: 10, perMinute: 60, maxOutstanding: 10 });
    const t0 = performance.now();
    eq(await budget.gate("h", Date.now() + 60_000), "unavailable", "gate fails closed");
    const elapsed = performance.now() - t0;
    if (elapsed > 50) throw new Error(`gate should fail fast during backoff (took ${elapsed.toFixed(1)} ms)`);
    eq(stub.state.connections, 1, "no reconnect during backoff");
    const reply = await client.run(["PING"]);
    if (String(reply.value).includes("do-not-print-this-password")) throw new Error("password leaked in reply");
    await sleep(80);
    eq(await client.ping(), "auth", "still auth after retry");
    eq(stub.state.connections, 2, "reconnect attempted only after backoff");
  } finally {
    client.close();
    await stub.close();
  }
});

await test("unreachable store reports unreachable and fails closed", async () => {
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: 1,
    connectTimeoutMs: 150,
    commandTimeoutMs: 150,
    reconnectBaseMs: 50,
    reconnectMaxMs: 100,
  });
  try {
    eq(await client.ping(), "unreachable", "health");
    const budget = new ValkeyMintBudget(client, { capacity: 10, perMinute: 60, maxOutstanding: 10 });
    eq(await budget.gate("h", Date.now() + 60_000), "unavailable", "gate");
    eq(await budget.outstanding(), null, "count unknown");
  } finally {
    client.close();
  }
});

await test("a command timeout destroys the socket, fails ALL pending, and never retries", async () => {
  let hold = false;
  const stub = await startStub({
    onCommand(socket, args) {
      const cmd = args[0].toUpperCase();
      if (hold) return;
      if (cmd === "PING") socket.write("+PONG\r\n");
    },
  });
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "pw",
    connectTimeoutMs: 500,
    commandTimeoutMs: 120,
    reconnectBaseMs: 40,
    reconnectMaxMs: 80,
  });
  try {
    eq((await client.run(["PING"])).value, "PONG", "warm-up");
    hold = true;
    const t0 = performance.now();
    const r1 = client.run(["HOLD", "1"]);
    const r2 = client.run(["HOLD", "2"]);
    const [a, b] = await Promise.all([r1, r2]);
    const elapsed = performance.now() - t0;
    eq(a.kind, "error", "first failed");
    eq(a.value, "unavailable", "first unavailable");
    eq(b.kind, "error", "second failed too");
    eq(b.value, "unavailable", "second unavailable");
    if (elapsed < 100) throw new Error(`timeout fired too early (${elapsed.toFixed(1)} ms)`);
    const holdCommands = stub.state.commands.filter((c) => c[0] === "HOLD");
    eq(holdCommands.length, 2, "each command sent exactly once (no retry)");
    eq(stub.state.connections, 1, "no reconnect yet");

    hold = false;
    const next = await client.run(["PING"]);
    eq(next.value, "PONG", "next command reconnects");
    eq(stub.state.connections, 2, "new connection");
    eq(stub.state.auths, 2, "AUTH once per new connection");
  } finally {
    client.close();
    await stub.close();
  }
});

await test("failed connect backs off, doubles, and fails fast during backoff", async () => {
  const stub = await startStub({ auth: "hold" }); // accepts TCP, never answers AUTH
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "pw",
    connectTimeoutMs: 80,
    commandTimeoutMs: 80,
    reconnectBaseMs: 80,
    reconnectMaxMs: 160,
  });
  try {
    const first = await client.run(["PING"]);
    eq(first.kind, "error", "first fails");
    eq(stub.state.connections, 1, "first connection attempt");
    const t0 = performance.now();
    const second = await client.run(["PING"]);
    const fast = performance.now() - t0;
    eq(second.kind, "error", "fast failure");
    if (fast > 50) throw new Error(`backoff call was not fast (${fast.toFixed(1)} ms)`);
    eq(stub.state.connections, 1, "no attempt during backoff");
    await sleep(95);
    await client.run(["PING"]);
    eq(stub.state.connections, 2, "second attempt after base delay");
    // The second failure doubles the backoff to 160 ms.
    await sleep(95);
    await client.run(["PING"]);
    eq(stub.state.connections, 2, "still backing off after 95 ms of the 160 ms window");
    await sleep(90);
    await client.run(["PING"]);
    eq(stub.state.connections, 3, "third attempt after the doubled delay");
  } finally {
    client.close();
    await stub.close();
  }
});

await test("pending cap refuses immediately instead of queueing", async () => {
  let hold = false;
  const heldReplies: string[] = [];
  const stub = await startStub({
    onCommand(socket, args) {
      const cmd = args[0].toUpperCase();
      if (hold && cmd === "HOLD") {
        heldReplies.push(args[1] ?? "");
        return;
      }
      if (cmd === "PING") socket.write("+PONG\r\n");
    },
  });
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "pw",
    connectTimeoutMs: 500,
    commandTimeoutMs: 1000,
    maxPending: 2,
  });
  try {
    eq((await client.run(["PING"])).value, "PONG", "warm-up");
    hold = true;
    const p1 = client.run(["HOLD", "1"]);
    const p2 = client.run(["HOLD", "2"]);
    await sleep(20);
    eq(heldReplies.length, 2, "two in flight");
    const p3 = await client.run(["HOLD", "3"]);
    eq(p3.kind, "error", "third refused");
    eq(p3.value, "unavailable", "as unavailable");
    eq(heldReplies.length, 2, "third never written to the socket");
    const socket = [...stub.state.sockets][0];
    socket.write("$1\r\n1\r\n$1\r\n2\r\n");
    eq((await p1).value, "1", "first completes");
    eq((await p2).value, "2", "second completes");
  } finally {
    client.close();
    await stub.close();
  }
});

await test("receive-buffer cap trips a protocol error and drops the socket", async () => {
  let big = false;
  const stub = await startStub({
    onCommand(socket, args) {
      const cmd = args[0].toUpperCase();
      if (cmd === "PING") {
        socket.write("+PONG\r\n");
        return;
      }
      if (cmd === "BIG" && big) {
        socket.write(`$200\r\n${"x".repeat(200)}\r\n`);
      }
    },
  });
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "pw",
    connectTimeoutMs: 500,
    commandTimeoutMs: 500,
    maxBufferBytes: 64,
  });
  try {
    eq((await client.run(["PING"])).value, "PONG", "warm-up");
    big = true;
    const reply = await client.run(["BIG"]);
    eq(reply.kind, "error", "buffer overflow fails pending");
    eq(reply.value, "unavailable", "as unavailable");
    big = false;
    const next = await client.run(["PING"]);
    eq(next.value, "PONG", "next command reconnects cleanly");
    eq(stub.state.connections, 2, "new connection after overflow");
  } finally {
    client.close();
    await stub.close();
  }
});

await test("idle server-side close is recovered by the next command; close() fails pending", async () => {
  const stub = await startStub();
  const client = new PooledValkeyClient({
    host: "127.0.0.1",
    port: stub.port,
    password: "pw",
    connectTimeoutMs: 500,
    commandTimeoutMs: 500,
  });
  try {
    eq((await client.run(["PING"])).value, "PONG", "warm-up");
    eq(stub.state.connections, 1, "one connection");
    stub.dropAll();
    await sleep(30);
    eq((await client.run(["PING"])).value, "PONG", "recovered");
    eq(stub.state.connections, 2, "new connection after idle close");
    eq(stub.state.auths, 2, "AUTH once on the new connection");

    // close() with a command in flight fails it and refuses further calls.
    let hold = true;
    const holding = await startStub({
      onCommand(socket, args) {
        const cmd = args[0].toUpperCase();
        if (cmd === "PING") socket.write("+PONG\r\n");
        else if (cmd === "HOLD" && !hold) socket.write("+OK\r\n");
      },
    });
    const client2 = new PooledValkeyClient({
      host: "127.0.0.1",
      port: holding.port,
      password: "pw",
      connectTimeoutMs: 500,
      commandTimeoutMs: 500,
    });
    await client2.run(["PING"]);
    const inflight = client2.run(["HOLD"]);
    await sleep(10);
    client2.close();
    hold = false;
    eq((await inflight).value, "unavailable", "in-flight failed on close");
    eq((await client2.run(["PING"])).value, "unavailable", "closed client refuses");
    await holding.close();
  } finally {
    client.close();
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// Against a real valkey-server when available
// ---------------------------------------------------------------------------

const valkeyBinary = Bun.which("valkey-server");
if (!valkeyBinary) {
  console.log("  – skipped: valkey-server on PATH section (stub tests above cover the client)");
  skipped++;
} else {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const server: Subprocess = spawn({
    cmd: [
      valkeyBinary,
      "--port",
      String(port),
      "--save",
      "",
      "--appendonly",
      "no",
      "--bind",
      "127.0.0.1",
      "--requirepass",
      "pooled-pw",
    ],
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    let client: PooledValkeyClient | null = null;
    for (let i = 0; i < 50; i++) {
      client = new PooledValkeyClient({
        host: "127.0.0.1",
        port,
        password: "pooled-pw",
        connectTimeoutMs: 500,
        commandTimeoutMs: 500,
      });
      if ((await client.ping()) === "ok") break;
      client.close();
      client = null;
      await sleep(100);
    }
    if (!client) throw new Error("valkey-server did not start");
    const c = client;
    await test("real store: pooled commands, pipelining and EVAL work with requirepass", async () => {
      const budget = new ValkeyMintBudget(c, { capacity: 3, perMinute: 60, maxOutstanding: 10 });
      eq(await budget.gate("h1", Date.now() + 60_000), "ok", "1");
      eq(await budget.gate("h2", Date.now() + 60_000), "ok", "2");
      eq(await budget.gate("h3", Date.now() + 60_000), "ok", "3");
      eq(await budget.gate("h4", Date.now() + 60_000), "limited", "limited");
      const results = await Promise.all(["e1", "e2", "e3"].map((x) => c.run(["ECHO", x])));
      eq(results.map((r) => r.value).join(","), "e1,e2,e3", "pipelined replies in order");
    });
  } finally {
    server.kill();
    await server.exited;
  }
}

console.log("--------------------------------------------------");
console.log(`${passed + skipped} tests: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);
