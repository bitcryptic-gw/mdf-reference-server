/**
 * The pooled NWC relay transport (ported from x402tip).
 *
 * What matters here is not that one call works — the transport suite already
 * covers the wire — but the four properties the 402 depends on:
 *
 *   - **one socket per relay per process**: repeated mints do not pay a relay
 *     handshake each time;
 *   - **per-request routing**: concurrent mints are answered by their own
 *     response, matched on the request id;
 *   - **bounded**: a stalled wallet is abandoned at the per-call deadline, and
 *     the in-flight cap refuses rather than queues;
 *   - **fail fast**: a socket that dies fails what was waiting on it, and a
 *     relay that just failed a connect is not dialled again immediately.
 *
 * Run with: bun run src/payment/lnbtc-relay-pool.test.ts
 */

import { schnorr } from "@noble/curves/secp256k1.js";
import { createHash } from "node:crypto";
import { decrypt, encrypt, getConversationKey } from "./lnbtc/nip44.ts";
import { NwcClient, NwcError } from "./lnbtc/nwc.ts";
import { RelayError, RelayPool, signEvent } from "./lnbtc/relay.ts";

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

async function throwsNwcKind(fn: () => Promise<unknown>, kind: string, m: string) {
  try {
    await fn();
  } catch (err) {
    if (err instanceof NwcError) {
      eq(err.kind, kind, `${m} (got: ${err.message})`);
      return;
    }
    throw err;
  }
  throw new Error(`${m}: expected a rejection`);
}

// ---------------------------------------------------------------------------
// A relay that behaves as the wallet
// ---------------------------------------------------------------------------

const WALLET_PRIV = Buffer.from(createHash("sha256").update("mdf-pool-test-wallet").digest()).toString("hex");
const WALLET_PUB = Buffer.from(schnorr.getPublicKey(Buffer.from(WALLET_PRIV, "hex"))).toString("hex");

interface RelayOptions {
  /** Do not answer NWC requests at all. */
  silent?: boolean;
  /** Answer with a delay, so concurrent requests overlap. */
  delayMs?: number;
  /** Close the socket instead of answering. */
  dropOnEvent?: boolean;
}

interface Harness {
  url: string;
  opens: () => number;
  events: () => number;
  stop: () => void;
}

function startRelay(options: RelayOptions = {}): Harness {
  let opens = 0;
  let events = 0;
  const server = Bun.serve<{ subs: Map<string, string> }>({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req, { data: { subs: new Map() } })) return;
      return new Response("relay", { status: 200 });
    },
    websocket: {
      open() {
        opens++;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as unknown[];
        if (msg[0] === "REQ") {
          // Remember which subscription belongs to which request event id: with
          // several requests on one socket, answering on "the current" one would
          // be wrong by construction.
          const filter = (msg[2] ?? {}) as { "#e"?: unknown };
          const eventId = Array.isArray(filter["#e"]) ? String(filter["#e"][0]) : "";
          if (eventId) ws.data.subs.set(eventId, String(msg[1]));
          return;
        }
        if (msg[0] !== "EVENT") return;
        const event = msg[1] as { id: string; pubkey: string; kind: number; tags: string[][]; content: string };
        if (event.kind !== 23194) return;
        events++;
        if (options.silent) return;
        if (options.dropOnEvent) {
          ws.close();
          return;
        }

        const conversationKey = getConversationKey(WALLET_PRIV, event.pubkey);
        const request = JSON.parse(decrypt(event.content, conversationKey)) as {
          method?: string;
          params?: Record<string, unknown>;
        };
        // Echo the request's description hash, so a response is identifiable as
        // the answer to *that* request (that is what per-request routing means).
        const paymentHash =
          typeof request.params?.description_hash === "string"
            ? request.params.description_hash
            : "ab".repeat(32);
        const result = { invoice: "lnbc10n1p3faketestinvoice", payment_hash: paymentHash };
        const payload = { result_type: request.method, error: null, result };
        const response = signEvent(
          {
            kind: 23195,
            tags: [
              ["e", event.id],
              ["p", event.pubkey],
              ["encryption", "nip44_v2"],
            ],
            content: encrypt(JSON.stringify(payload), conversationKey, Buffer.from("11".repeat(32), "hex")),
          },
          WALLET_PRIV
        );
        const sub = ws.data.subs.get(event.id) ?? "sub";
        const send = () => ws.send(JSON.stringify(["EVENT", sub, response]));
        if (options.delayMs) setTimeout(send, options.delayMs);
        else send();
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    opens: () => opens,
    events: () => events,
    stop: () => server.stop(true),
  };
}

const uri = (relays: string[]) =>
  `nostr+walletconnect://${WALLET_PUB}?${relays
    .map((r) => `relay=${encodeURIComponent(r)}`)
    .join("&")}&secret=${"cd".repeat(32)}`;

console.log("mdf-server NWC relay pool");
console.log("--------------------------------------------------");

await test("repeated mints reuse one socket per relay", async () => {
  const relay = startRelay();
  const client = new NwcClient({ uri: uri([relay.url]) });
  try {
    for (let i = 0; i < 5; i++) {
      await client.makeInvoice({
        amountMsat: 1000,
        descriptionHash: `${i}`.padStart(64, "0"),
        expirySeconds: 300,
      });
    }
    eq(relay.events(), 5, "five requests went over the wire");
    eq(relay.opens(), 1, "one socket, not five");
  } finally {
    client.close();
    relay.stop();
  }
});

await test("concurrent mints are matched to their own responses", async () => {
  const relay = startRelay({ delayMs: 40 });
  const client = new NwcClient({ uri: uri([relay.url]) });
  try {
    const hashes = ["a1", "b2", "c3", "d4"].map((h) => h.repeat(32));
    const made = await Promise.all(
      hashes.map((descriptionHash) =>
        client.makeInvoice({ amountMsat: 1000, descriptionHash, expirySeconds: 300 })
      )
    );
    eq(relay.opens(), 1, "still one socket");
    made.forEach((invoice, i) => eq(invoice.paymentHash, hashes[i], `response ${i} routed to its request`));
  } finally {
    client.close();
    relay.stop();
  }
});

await test("a stalled wallet is abandoned at the per-call mint deadline", async () => {
  const relay = startRelay({ silent: true });
  const client = new NwcClient({
    uri: uri([relay.url]),
    connectTimeoutMs: 2000,
    responseTimeoutMs: 10_000,
    mintTimeoutMs: 300,
  });
  try {
    const started = Date.now();
    await throwsNwcKind(
      () =>
        client.makeInvoice({ amountMsat: 1000, descriptionHash: "ef".repeat(32), expirySeconds: 300 }),
      "timeout",
      "mint times out"
    );
    const elapsed = Date.now() - started;
    assert(elapsed < 2000, `bounded by mintTimeoutMs, not the response timeout (${elapsed}ms)`);
  } finally {
    client.close();
    relay.stop();
  }
});

await test("a socket that dies fails what was waiting on it", async () => {
  const relay = startRelay({ dropOnEvent: true });
  const client = new NwcClient({ uri: uri([relay.url]), mintTimeoutMs: 5000 });
  try {
    const started = Date.now();
    await throwsNwcKind(
      () =>
        client.makeInvoice({ amountMsat: 1000, descriptionHash: "cd".repeat(32), expirySeconds: 300 }),
      "unreachable",
      "a dropped socket is unreachable, not a hang"
    );
    assert(Date.now() - started < 3000, "failed without waiting for the deadline");
  } finally {
    client.close();
    relay.stop();
  }
});

await test("the in-flight cap refuses instead of queueing", async () => {
  const relay = startRelay({ silent: true });
  const pool = new RelayPool([relay.url], WALLET_PUB, {
    connectTimeoutMs: 2000,
    responseTimeoutMs: 5000,
    maxInFlight: 1,
  });
  try {
    const event = signEvent({ kind: 23194, tags: [["p", WALLET_PUB]], content: "x" }, "cd".repeat(32));
    const first = pool.request(event, () => true);
    first.catch(() => {});
    const second = await pool
      .request(event, () => true)
      .then(() => "resolved")
      .catch((err: Error) => err.message);
    assert(/too many NWC requests in flight/.test(String(second)), `second refused: ${second}`);
    pool.close();
    await first.catch(() => {});
  } finally {
    relay.stop();
  }
});

await test("a relay that just failed a connect is not dialled again immediately", async () => {
  const dead = "ws://127.0.0.1:1"; // nothing listens here
  const pool = new RelayPool([dead], WALLET_PUB, {
    connectTimeoutMs: 300,
    responseTimeoutMs: 1000,
    reconnectBaseMs: 250,
    reconnectMaxMs: 8000,
  });
  try {
    const event = signEvent({ kind: 23194, tags: [], content: "x" }, "cd".repeat(32));
    const first = await pool.request(event, () => true).catch((err: Error) => err.message);
    assert(!/backing off/.test(String(first)), `first attempt dials: ${first}`);
    const second = await pool.request(event, () => true).catch((err: Error) => err.message);
    assert(/backing off/.test(String(second)), `second attempt backs off: ${second}`);
  } finally {
    pool.close();
  }
});

await test("a pool with no relay refuses rather than hanging", async () => {
  const pool = new RelayPool([], WALLET_PUB, { connectTimeoutMs: 300, responseTimeoutMs: 300 });
  try {
    const event = signEvent({ kind: 23194, tags: [], content: "x" }, "cd".repeat(32));
    const message = await pool.request(event, () => true).catch((err: RelayError) => err.message);
    eq(message, "no relay configured", "clear refusal");
  } finally {
    pool.close();
  }
});

console.log("--------------------------------------------------");
console.log(`${passed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
