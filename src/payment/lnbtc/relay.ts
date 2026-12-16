/**
 * A deliberately small Nostr relay client: enough for NWC, and no more.
 *
 * NWC is one request/response exchange per invoice over a relay, so this is not
 * a general-purpose Nostr library. What it does do carefully:
 *
 *  - **signed events**: id = SHA-256 of the NIP-01 serialisation, signed BIP-340;
 *  - **verified responses**: an incoming event is only accepted if its id matches
 *    its content, its signature verifies against the wallet pubkey, and it tags
 *    our request — a relay is not trusted to hand us a well-formed answer;
 *  - **bounded waits**: connect and response both have deadlines, so a silent
 *    relay cannot hang a 402;
 *  - **one long-lived socket per relay** (`RelayPool`), carrying many requests:
 *    each request is its own REQ subscription, matched to its own response by
 *    the request id it names.
 *
 * **Provenance.** The pool is ported from `bitcryptic-gw/x402tip` at commit
 * `db26969` (its `src/kit/lnbtc/relay.ts`), where it was built and measured
 * against the same Alby Hub: the per-mint WebSocket dial it removes cost
 * ~1.16 s against Alby's public relays and ~57 ms against a relay next to the
 * hub. The only changes here are the header comment and the fact that this copy
 * has no payer; the wire behaviour is identical on purpose, so a fix in one
 * place is a fix in both.
 */

import { createHash, randomBytes } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";

export const NWC_REQUEST_KIND = 23194;
export const NWC_RESPONSE_KIND = 23195;

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export class RelayError extends Error {
  readonly kind: "unreachable" | "timeout" | "rejected" | "malformed";
  constructor(kind: RelayError["kind"], message: string) {
    super(message);
    this.name = "RelayError";
    this.kind = kind;
  }
}

/** NIP-01 event serialisation → id. */
export function eventId(event: {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}): string {
  const serialised = JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
  return createHash("sha256").update(serialised, "utf8").digest("hex");
}

/** Build and sign an event. */
export function signEvent(
  event: { kind: number; tags: string[][]; content: string; created_at?: number },
  privateKeyHex: string
): NostrEvent {
  const priv = hexToBytes(privateKeyHex);
  const pubkey = Buffer.from(schnorr.getPublicKey(priv)).toString("hex"); // x-only, 64 hex
  const base = {
    pubkey,
    created_at: event.created_at ?? Math.floor(Date.now() / 1000),
    kind: event.kind,
    tags: event.tags,
    content: event.content,
  };
  const id = eventId(base);
  const sig = Buffer.from(schnorr.sign(hexToBytes(id), priv)).toString("hex");
  return { id, ...base, sig };
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new RelayError("malformed", "invalid hex input");
  }
  return new Uint8Array(Buffer.from(clean, "hex"));
}

/**
 * Structural and cryptographic validation of an incoming event. Returns the
 * event when it is genuinely from `expectedAuthor`, else a reason.
 */
export function verifyEvent(
  raw: unknown,
  expectedAuthor: string
): { ok: true; event: NostrEvent } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "not an object" };
  const e = raw as Partial<NostrEvent>;
  if (
    typeof e.id !== "string" ||
    typeof e.pubkey !== "string" ||
    typeof e.created_at !== "number" ||
    typeof e.kind !== "number" ||
    !Array.isArray(e.tags) ||
    typeof e.content !== "string" ||
    typeof e.sig !== "string"
  ) {
    return { ok: false, reason: "malformed event" };
  }
  if (e.pubkey !== expectedAuthor) return { ok: false, reason: "unexpected author" };

  const expectedId = eventId({
    pubkey: e.pubkey,
    created_at: e.created_at,
    kind: e.kind,
    tags: e.tags as string[][],
    content: e.content,
  });
  if (expectedId !== e.id) return { ok: false, reason: "id does not match content" };

  let valid = false;
  try {
    valid = schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "bad signature" };

  return { ok: true, event: e as NostrEvent };
}

// ---------------------------------------------------------------------------
// Socket
// ---------------------------------------------------------------------------

export interface RelayOptions {
  connectTimeoutMs: number;
  responseTimeoutMs: number;
  /**
   * Hard cap on one request end to end, connect included. Defaults to
   * `connectTimeoutMs + responseTimeoutMs`; a caller that needs a tighter bound
   * (the 402 does, at `lightning.nwc.mint_timeout_ms`) can set it.
   */
  requestDeadlineMs?: number;
  /**
   * Requests in flight across the whole pool, per process. Beyond it a request
   * is refused immediately rather than queued: the app's mint cap already bounds
   * arrival rate, and a queue would turn a slow relay into unbounded latency.
   */
  maxInFlight?: number;
  /** First reconnect delay after a failed connect attempt, then doubling. */
  reconnectBaseMs?: number;
  /** Ceiling for that doubling. */
  reconnectMaxMs?: number;
}

const DEFAULT_MAX_IN_FLIGHT = 16;
const DEFAULT_RECONNECT_BASE_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 8_000;

interface PendingRequest {
  subscriptionId: string;
  accept: (event: NostrEvent) => boolean;
  resolve: (event: NostrEvent) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Host only — never the path or query of a relay URL, and never the URI. */
function relayHostLabel(url: string): string {
  try {
    return new URL(url).host || "relay";
  } catch {
    return "relay";
  }
}

/**
 * One relay socket, carrying **many** NWC requests in turn.
 *
 * NWC is one request/response exchange per call, and the exchange is identified
 * by the request event's id: the response is a kind-23195 event tagged `["e",
 * <request id>]`. So the socket keeps a map of pending requests keyed by that id,
 * answers each on its own REQ subscription, and closes that subscription when the
 * answer arrives or the request expires. Requests do not have to be sequential —
 * concurrent mints are matched to their own responses — and the socket lives
 * across calls, which is the point: a fresh WebSocket per mint paid a relay
 * handshake on every 402 (measured at 57 ms against the local relay, 1164 ms
 * against Alby's before it).
 */
export class RelayConnection {
  private readonly socket: WebSocket;
  private readonly url: string;
  private readonly hostLabel: string;
  private readonly walletPubkey: string;
  private readonly options: RelayOptions;
  private pending = new Map<string, PendingRequest>();
  private closed = false;

  private constructor(socket: WebSocket, url: string, walletPubkey: string, options: RelayOptions) {
    this.socket = socket;
    this.url = url;
    this.hostLabel = relayHostLabel(url);
    this.walletPubkey = walletPubkey;
    this.options = options;
  }

  /** True while this socket can still be used (open and not closed by us). */
  get open(): boolean {
    return !this.closed;
  }

  /** The relay's host, for error messages that carry no URI. */
  get host(): string {
    return this.hostLabel;
  }

  static connect(url: string, walletPubkey: string, options: RelayOptions): Promise<RelayConnection> {
    const label = relayHostLabel(url);
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch (err) {
        reject(new RelayError("unreachable", `relay ${label}: ${(err as Error).message}`));
        return;
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        reject(new RelayError("timeout", `relay ${label}: connect timed out`));
      }, options.connectTimeoutMs);

      const connection = new RelayConnection(socket, url, walletPubkey, options);

      socket.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(connection);
      });
      socket.addEventListener("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new RelayError("unreachable", `relay ${label}: connection failed`));
      });
      socket.addEventListener("message", (event: MessageEvent) =>
        connection.onMessage(typeof event.data === "string" ? event.data : "")
      );
      socket.addEventListener("close", () => {
        connection.closed = true;
        connection.failAll(new RelayError("unreachable", `relay ${label}: connection closed`));
      });
    });
  }

  private onMessage(data: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(msg)) return;

    const [type, ...rest] = msg as [string, ...unknown[]];

    if (type === "EVENT") {
      this.onEvent(rest);
      return;
    }

    if (type === "OK") {
      // ["OK", id, accepted, message] — a rejected publish is a hard failure for
      // that one request, not for the others sharing the socket.
      const eventId = typeof rest[0] === "string" ? rest[0] : "";
      const accepted = rest[1];
      const message = typeof rest[2] === "string" ? rest[2] : "";
      if (accepted === false) {
        this.settle(
          eventId,
          new RelayError(
            /restricted|unauthori[sz]ed|permission/i.test(message) ? "rejected" : "malformed",
            `relay ${this.hostLabel} rejected the request: ${message || "no reason"}`
          )
        );
      }
      return;
    }

    if (type === "CLOSED") {
      // ["CLOSED", subscriptionId, message] — the relay ended one subscription.
      const subscriptionId = typeof rest[0] === "string" ? rest[0] : "";
      const message = typeof rest[1] === "string" ? rest[1] : "";
      const eventId = this.eventIdForSubscription(subscriptionId);
      if (eventId) {
        this.settle(
          eventId,
          new RelayError("rejected", `relay ${this.hostLabel}: ${message || "subscription closed"}`)
        );
      }
      return;
    }
    // NOTICE is relay chatter with no request attached to it: with many requests
    // in flight there is nothing to attribute it to, so it is ignored.
  }

  private onEvent(rest: unknown[]): void {
    const subscriptionId = typeof rest[0] === "string" ? rest[0] : "";
    const checked = verifyEvent(rest[1], this.walletPubkey);
    if (!checked.ok) return; // forged, malformed, or not from the wallet

    // Route by the request id the response names, not by the subscription id a
    // relay put on the frame: an unknown or already-finished request id has no
    // pending entry and is dropped.
    const tag = (checked.event.tags ?? []).find((t) => t[0] === "e");
    const eventId = tag && typeof tag[1] === "string" ? tag[1] : "";
    if (!eventId) return;
    const pending = this.pending.get(eventId);
    if (!pending) return;
    // Defence in depth: the frame must also name the subscription we opened.
    if (subscriptionId !== pending.subscriptionId) return;
    if (!pending.accept(checked.event)) return;
    this.settle(eventId, undefined, checked.event);
  }

  private eventIdForSubscription(subscriptionId: string): string | null {
    if (!subscriptionId) return null;
    for (const [eventId, pending] of this.pending) {
      if (pending.subscriptionId === subscriptionId) return eventId;
    }
    return null;
  }

  /**
   * Publish `event` and wait for a response event that `accept` claims.
   *
   * Subscribes *before* publishing so a fast wallet response cannot be missed,
   * and closes that subscription when the request finishes — the socket itself
   * stays open for the next one.
   */
  request(
    event: NostrEvent,
    accept: (event: NostrEvent) => boolean,
    signal?: AbortSignal
  ): Promise<NostrEvent> {
    if (this.closed) {
      return Promise.reject(new RelayError("unreachable", `relay ${this.hostLabel}: connection is closed`));
    }
    if (this.pending.has(event.id)) {
      return Promise.reject(new RelayError("malformed", "that request is already in flight"));
    }

    const subscriptionId = "mdf-" + randomBytes(6).toString("hex");

    return new Promise<NostrEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(
          event.id,
          new RelayError("timeout", `relay ${this.hostLabel}: wallet did not answer in time`)
        );
      }, this.options.responseTimeoutMs);

      this.pending.set(event.id, { subscriptionId, accept, resolve, reject, timer });

      if (signal) {
        const abort = () =>
          this.settle(event.id, new RelayError("unreachable", "request aborted by another relay"));
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
      }

      this.send([
        "REQ",
        subscriptionId,
        {
          kinds: [NWC_RESPONSE_KIND],
          authors: [this.walletPubkey],
          "#e": [event.id],
          limit: 1,
        },
      ]);
      this.send(["EVENT", event]);
    });
  }

  /** Finish one request: clear its timer, close its subscription, settle it. */
  private settle(eventId: string, err?: Error, response?: NostrEvent): void {
    const pending = this.pending.get(eventId);
    if (!pending) return;
    this.pending.delete(eventId);
    clearTimeout(pending.timer);
    this.send(["CLOSE", pending.subscriptionId]);
    if (err) pending.reject(err);
    else if (response) pending.resolve(response);
  }

  private failAll(err: Error): void {
    for (const eventId of [...this.pending.keys()]) this.settle(eventId, err);
  }

  private send(message: unknown[]): void {
    try {
      this.socket.send(JSON.stringify(message));
    } catch (err) {
      // The socket is gone; everything waiting on it has to hear that.
      this.failAll(new RelayError("unreachable", `relay ${this.hostLabel}: send failed: ${(err as Error).message}`));
    }
  }

  close(): void {
    this.closed = true;
    this.failAll(new RelayError("unreachable", `relay ${this.hostLabel}: connection closed`));
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

interface RelaySlot {
  url: string;
  hostLabel: string;
  connection: RelayConnection | null;
  /** A connect attempt in progress, shared by every request that wants it. */
  connecting: Promise<RelayConnection> | null;
  /** Consecutive failed *connect* attempts. */
  failures: number;
  /** No connect attempt before this instant (ms epoch). */
  retryAt: number;
}

/**
 * One long-lived connection per relay, for the life of the process.
 *
 * This is the pipelined-Valkey discipline applied to NWC: a connection is opened
 * once, many requests ride it, and the failure modes are explicit —
 *
 *   - **reconnect with backoff.** A failed *connect* is retried after 250 ms,
 *     doubling to 8 s. A socket that drops mid-life reconnects on the next
 *     request without a delay: an established socket closing is usually a relay
 *     restart, and the caller is already bounded by `lnbtc_mint_timeout_ms`.
 *   - **bounded.** In-flight requests per pool are capped, each request has its
 *     own response deadline, and a request that arrives while a relay is backing
 *     off fails immediately instead of waiting for it.
 *   - **no waiting for the slowest relay.** Every relay is dialled in parallel,
 *     but the first connection open publishes and the first valid response wins;
 *     the losers' requests are aborted and their subscriptions closed. The live
 *     URI names one relay; this keeps several correct.
 *   - **fail fast on death.** A socket that closes fails every request on it, so
 *     nothing waits on a connection that is already gone.
 *
 * Nothing here is trusted: responses are still verified against the wallet
 * pubkey, encrypted per request, and matched to the request id — see
 * `RelayConnection.onEvent` and `NwcClient.call`.
 */
export class RelayPool {
  private readonly slots: RelaySlot[];
  private readonly walletPubkey: string;
  private readonly options: RelayOptions;
  private readonly maxInFlight: number;
  private inflight = 0;
  private closed = false;

  constructor(urls: readonly string[], walletPubkey: string, options: RelayOptions) {
    this.walletPubkey = walletPubkey;
    this.options = options;
    this.maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.slots = urls.map((url) => ({
      url,
      hostLabel: relayHostLabel(url),
      connection: null,
      connecting: null,
      failures: 0,
      retryAt: 0,
    }));
  }

  /** Relay hosts this pool talks to — for logs and probes, never the URI. */
  get hosts(): string[] {
    return this.slots.map((slot) => slot.hostLabel);
  }

  /**
   * Publish on every relay as it connects and resolve with the first response
   * that `accept` claims. Aborting the losers happens on settle, never earlier.
   *
   * `deadlineMs` overrides the pool's own request deadline for this call only —
   * the 402 passes `mint_timeout_ms` so a stalled wallet is abandoned there, and
   * its in-flight slot released, instead of lingering for the response timeout.
   */
  async request(
    event: NostrEvent,
    accept: (event: NostrEvent) => boolean,
    deadlineMs?: number
  ): Promise<NostrEvent> {
    if (this.closed) throw new RelayError("unreachable", "relay pool is closed");
    if (this.slots.length === 0) throw new RelayError("unreachable", "no relay configured");
    if (this.inflight >= this.maxInFlight) {
      throw new RelayError(
        "unreachable",
        `too many NWC requests in flight (${this.inflight}/${this.maxInFlight})`
      );
    }

    this.inflight++;
    const abort = new AbortController();
    const deadline =
      deadlineMs ?? this.options.requestDeadlineMs ?? this.options.connectTimeoutMs + this.options.responseTimeoutMs;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const attempts = this.slots.map((slot) => this.attempt(slot, event, accept, abort.signal));
      // Losers reject after the winner settles; those rejections are expected.
      for (const attempt of attempts) attempt.catch(() => {});
      // The first valid response wins; the deadline bounds the whole thing even
      // if every relay is still connecting.
      const expired = new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(
          () =>
            reject(
              new RelayError("timeout", `relay request exceeded its ${deadline}ms deadline`)
            ),
          deadline
        );
      });
      try {
        return await Promise.race([Promise.any(attempts), expired]);
      } catch (err) {
        if (err instanceof AggregateError) throw preferredError(err.errors ?? []);
        throw err;
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      abort.abort();
      this.inflight--;
    }
  }

  private async attempt(
    slot: RelaySlot,
    event: NostrEvent,
    accept: (event: NostrEvent) => boolean,
    signal: AbortSignal
  ): Promise<NostrEvent> {
    const connection = await this.ensure(slot);
    if (signal.aborted) throw new RelayError("unreachable", "request aborted by another relay");
    return connection.request(event, accept, signal);
  }

  /** The open connection for a slot, connecting (or refusing to) as needed. */
  private async ensure(slot: RelaySlot): Promise<RelayConnection> {
    if (slot.connection?.open) return slot.connection;
    if (slot.connecting) return slot.connecting;

    const wait = slot.retryAt - Date.now();
    if (wait > 0) {
      throw new RelayError(
        "unreachable",
        `relay ${slot.hostLabel}: backing off after ${slot.failures} failed connect attempt(s)`
      );
    }

    const connecting = (async (): Promise<RelayConnection> => {
      try {
        const connection = await RelayConnection.connect(slot.url, this.walletPubkey, this.options);
        slot.connection = connection;
        slot.failures = 0;
        slot.retryAt = 0;
        return connection;
      } catch (err) {
        slot.connection = null;
        slot.failures += 1;
        const base = this.options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
        const cap = this.options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
        const delay = Math.min(base * 2 ** (slot.failures - 1), cap);
        slot.retryAt = Date.now() + delay;
        throw err instanceof RelayError
          ? err
          : new RelayError("unreachable", `relay ${slot.hostLabel}: ${(err as Error).message}`);
      } finally {
        slot.connecting = null;
      }
    })();

    slot.connecting = connecting;
    return connecting;
  }

  close(): void {
    this.closed = true;
    for (const slot of this.slots) {
      slot.connection?.close();
      slot.connection = null;
    }
  }
}

/** The most useful of several failures, for the caller's categorisation. */
function preferredError(errors: unknown[]): Error {
  const relayErrors = errors.filter((err): err is RelayError => err instanceof RelayError);
  return (
    relayErrors.find((err) => err.kind === "timeout") ??
    relayErrors[0] ??
    (errors[0] instanceof Error ? errors[0] : new RelayError("unreachable", String(errors[0])))
  );
}
