/**
 * A long-lived, pipelined Valkey client for the mint gate.
 *
 * The mint gate is the unpaid hot path: two serial round trips before 0.3.2
 * became one, and each fresh connection used to cost connect + AUTH + command.
 * This client keeps one socket per process, AUTHs once per connection, and
 * pipelines commands in a FIFO so each request pays one network RTT.
 *
 * Fail closed, unambiguously. A pipelined stream cannot skip a missing reply —
 * a timeout, socket error/close, protocol error or buffer overflow destroys the
 * socket and fails EVERY pending command as unavailable. Nothing is retried
 * because the outcome of an in-flight command is ambiguous. The next command
 * triggers a reconnect.
 *
 * The replay and token stores deliberately keep the fresh-connection
 * `ValkeyClient`: their commands are on the paid path, not the unpaid hot path,
 * and the replay `SET NX` is where "unavailable must be unambiguous" matters
 * most. This file is only for the shared mint budget/cap.
 */

import { connect, type Socket } from "node:net";
import {
  encodeResp,
  isAuthError,
  parseResp,
  type RespReply,
  type ValkeyCommandClient,
  type ValkeyHealth,
  type ValkeyOptions,
} from "./valkey.ts";

export interface PooledValkeyOptions extends ValkeyOptions {
  /** Refuse immediately instead of queueing beyond this many pending commands. */
  maxPending?: number;
  /** Receive buffer ceiling; exceeding it is a protocol error and drops the socket. */
  maxBufferBytes?: number;
  /** First reconnect delay after a failed connect/AUTH, then doubling. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

interface PendingCommand {
  resolve: (reply: RespReply) => void;
  reject: (err: PooledValkeyError) => void;
  timer: ReturnType<typeof setTimeout>;
}

type FailureKind = "unavailable" | "auth";

export class PooledValkeyError extends Error {
  readonly kind: FailureKind;
  constructor(kind: FailureKind, message = kind) {
    super(message);
    this.name = "PooledValkeyError";
    this.kind = kind;
  }
}

const DEFAULT_CONNECT_TIMEOUT_MS = 2000;
const DEFAULT_COMMAND_TIMEOUT_MS = 2000;
const DEFAULT_MAX_PENDING = 64;
const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024;
const DEFAULT_RECONNECT_BASE_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 8000;
const KEEPALIVE_MS = 30_000;

export class PooledValkeyClient implements ValkeyCommandClient {
  private readonly host: string;
  private readonly port: number;
  private readonly password?: string;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly maxPending: number;
  private readonly maxBufferBytes: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private socket: Socket | null = null;
  private ready = false;
  private connecting: Promise<void> | null = null;
  private pending: PendingCommand[] = [];
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  /** Consecutive failed connect/AUTH attempts, for exponential backoff. */
  private failures = 0;
  /** No connect attempt before this epoch ms. */
  private retryAt = 0;
  /** Why the last failed attempt failed; distinguishes health auth vs unreachable. */
  private failureKind: FailureKind = "unavailable";
  /** True while the connection's single AUTH is in flight. */
  private handshaking = false;

  constructor(options: PooledValkeyOptions) {
    this.host = options.host;
    this.port = options.port;
    this.password = options.password;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  }

  /** Run one command on the shared connection; never throws, never retries. */
  async run(args: string[]): Promise<RespReply> {
    if (this.closed) return { kind: "error", value: "unavailable" };
    try {
      await this.ensureReady();
      if (this.pending.length >= this.maxPending) {
        return { kind: "error", value: "unavailable" };
      }
      return await this.send(args);
    } catch (err) {
      if (err instanceof PooledValkeyError) {
        return { kind: "error", value: err.kind === "auth" ? "auth" : "unavailable" };
      }
      return { kind: "error", value: "unavailable" };
    }
  }

  /** AUTH + PING on the pooled connection; ok / auth / unreachable only. */
  async ping(): Promise<ValkeyHealth> {
    if (this.closed) return "unreachable";
    if (!this.ready && Date.now() < this.retryAt) {
      return this.failureKind === "auth" ? "auth" : "unreachable";
    }
    const reply = await this.run(["PING"]);
    if (reply.kind === "simple" && reply.value === "PONG") return "ok";
    if (reply.kind === "error" && (isAuthError(reply.value) || reply.value === "auth")) {
      return "auth";
    }
    if (this.failureKind === "auth" && Date.now() < this.retryAt) return "auth";
    return "unreachable";
  }

  /** Destroy the socket and fail pending calls. Called on shutdown. */
  close(): void {
    this.closed = true;
    const socket = this.socket;
    if (socket) this.failSocket(socket, "unavailable");
  }

  private ensureReady(): Promise<void> {
    if (this.closed) return Promise.reject(new PooledValkeyError("unavailable"));
    if (this.socket && !this.socket.destroyed && this.ready) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (Date.now() < this.retryAt) {
      return Promise.reject(new PooledValkeyError(this.failureKind === "auth" ? "auth" : "unavailable"));
    }
    const attempt = this.connectAndAuth().finally(() => {
      if (this.connecting === attempt) this.connecting = null;
    });
    this.connecting = attempt;
    return attempt;
  }

  private async connectAndAuth(): Promise<void> {
    let socket: Socket | null = null;
    try {
      socket = await this.openSocket();
      if (this.closed) {
        socket.destroy();
        throw new PooledValkeyError("unavailable");
      }
      this.socket = socket;
      this.ready = false;
      this.buffer = Buffer.alloc(0);
      this.attach(socket);

      if (this.password) {
        this.handshaking = true;
        let reply: RespReply;
        try {
          reply = await this.sendOnSocket(socket, ["AUTH", this.password]);
        } finally {
          this.handshaking = false;
        }
        if (reply.kind === "error") {
          const kind: FailureKind = isAuthError(reply.value) ? "auth" : "unavailable";
          throw new PooledValkeyError(kind);
        }
      }

      if (this.socket !== socket || socket.destroyed) {
        throw new PooledValkeyError("unavailable");
      }
      this.ready = true;
      this.failures = 0;
      this.retryAt = 0;
      this.failureKind = "unavailable";
    } catch (err) {
      const kind: FailureKind = err instanceof PooledValkeyError ? err.kind : "unavailable";
      if (socket && this.socket === socket) this.failSocket(socket, kind);
      else if (socket) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      if (!this.closed) {
        this.scheduleBackoff(kind);
        throw err instanceof PooledValkeyError ? err : new PooledValkeyError("unavailable");
      }
      throw new PooledValkeyError("unavailable");
    }
  }

  private openSocket(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new PooledValkeyError("unavailable"));
      }, this.connectTimeoutMs);
      socket.once("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new PooledValkeyError("unavailable"));
      });
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.setNoDelay(true);
          socket.setKeepAlive(true, KEEPALIVE_MS);
        } catch {
          /* socket already gone; the close listener handles it */
        }
        resolve(socket);
      });
    });
  }

  private attach(socket: Socket): void {
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
    socket.on("error", () => this.failSocket(socket, "unavailable"));
    socket.on("close", () => this.failSocket(socket, "unavailable"));
  }

  private send(args: string[]): Promise<RespReply> {
    const socket = this.socket;
    if (!socket || socket.destroyed || !this.ready) {
      return Promise.reject(new PooledValkeyError("unavailable"));
    }
    return this.sendOnSocket(socket, args);
  }

  private sendOnSocket(socket: Socket, args: string[]): Promise<RespReply> {
    return new Promise<RespReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        // One reply is missing: the stream can no longer be matched safely.
        // Destroy and fail every pending command; never retry.
        this.failSocket(socket, "unavailable");
      }, this.commandTimeoutMs);
      this.pending.push({ resolve, reject, timer });
      try {
        socket.write(encodeResp(args));
      } catch {
        clearTimeout(timer);
        this.failSocket(socket, "unavailable");
      }
    });
  }

  private onData(socket: Socket, chunk: Buffer): void {
    if (this.socket !== socket || socket.destroyed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > this.maxBufferBytes) {
      this.failSocket(socket, "unavailable");
      return;
    }
    for (;;) {
      const parsed = parseResp(this.buffer);
      if (!parsed) return;
      this.buffer = parsed.rest;
      const pending = this.pending.shift();
      if (!pending) {
        // A reply with no command means the stream is out of sync.
        this.failSocket(socket, "unavailable");
        return;
      }
      clearTimeout(pending.timer);
      pending.resolve(parsed.reply);
      if (parsed.reply.kind === "error" && isAuthError(parsed.reply.value) && !this.handshaking) {
        this.failureKind = "auth";
        this.failSocket(socket, "auth");
        this.scheduleBackoff("auth");
        return;
      }
    }
  }

  private failSocket(socket: Socket, kind: FailureKind): void {
    if (this.socket !== socket) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    this.socket = null;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    const pending = this.pending;
    this.pending = [];
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(new PooledValkeyError(kind));
    }
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }

  private scheduleBackoff(kind: FailureKind): void {
    this.failures += 1;
    this.failureKind = kind;
    const delay = Math.min(
      this.reconnectBaseMs * 2 ** (this.failures - 1),
      this.reconnectMaxMs
    );
    this.retryAt = Date.now() + delay;
  }
}
