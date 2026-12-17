/**
 * A minimal Valkey (RESP) client: connect, optional AUTH, one command, close.
 *
 * Deliberately the same shape as the replay store's original inline client: a
 * fresh short-lived connection per call, because a mint control that runs at
 * most a few times a second gains nothing from a pool and loses the property
 * that "unavailable" is unambiguous. The tailnet is WireGuard-encrypted, so
 * plain `redis://` is acceptable and documented as such.
 *
 * This module owns the wire format (`parseResp`, `encodeResp`) so the replay
 * store, the token store and the mint budget cannot drift apart. Only scalars
 * are parsed: every script here returns an integer on purpose, which keeps the
 * parser small and makes a protocol surprise a loud failure rather than a
 * misread array.
 */

import { connect, type Socket } from "node:net";

export interface ValkeyOptions {
  host: string;
  port: number;
  /** Read from a mounted file by the loader; never logged. */
  password?: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export interface RespReply {
  kind: "simple" | "error" | "integer" | "bulk" | "nil";
  value?: string;
}

export type ValkeyHealth = "ok" | "auth" | "unreachable";

/**
 * The command surface the mint budget needs. The replay and token stores keep
 * the fresh-connection ValkeyClient; the mint budget uses PooledValkeyClient.
 */
export interface ValkeyCommandClient {
  run(args: string[]): Promise<RespReply>;
  ping(): Promise<ValkeyHealth>;
  close?(): void;
}

/** Does a RESP error mean "you are not authenticated" rather than "no server"? */
export function isAuthError(message: string | undefined): boolean {
  return !!message && /^(NOAUTH|WRONGPASS)/.test(message);
}

export class ValkeyClient {
  private readonly options: Required<Omit<ValkeyOptions, "password">> & { password?: string };

  constructor(options: ValkeyOptions) {
    this.options = {
      host: options.host,
      port: options.port,
      password: options.password,
      connectTimeoutMs: options.connectTimeoutMs ?? 2000,
      commandTimeoutMs: options.commandTimeoutMs ?? 2000,
    };
  }

  /** Run one command on a fresh authenticated connection. */
  async run(args: string[]): Promise<RespReply> {
    let socket: Socket | null = null;
    try {
      socket = await this.connect();
      if (this.options.password) {
        const auth = await this.command(socket, ["AUTH", this.options.password]);
        if (auth.kind === "error") return auth;
      }
      return await this.command(socket, args);
    } catch (err) {
      return { kind: "error", value: (err as Error).message.slice(0, 120) };
    } finally {
      socket?.destroy();
    }
  }

  /** AUTH + PING on a fresh connection, exactly as a real command would. */
  async ping(): Promise<"ok" | "auth" | "unreachable"> {
    let socket: Socket | null = null;
    try {
      socket = await this.connect();
      if (this.options.password) {
        const auth = await this.command(socket, ["AUTH", this.options.password]);
        if (auth.kind === "error") return isAuthError(auth.value) ? "auth" : "unreachable";
      }
      const reply = await this.command(socket, ["PING"]);
      if (reply.kind === "error") return isAuthError(reply.value) ? "auth" : "unreachable";
      return reply.kind === "simple" && reply.value === "PONG" ? "ok" : "unreachable";
    } catch {
      return "unreachable";
    } finally {
      socket?.destroy();
    }
  }

  private connect(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.options.host, port: this.options.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("valkey connect timeout"));
      }, this.options.connectTimeoutMs);
      socket.once("error", (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.setTimeout(this.options.commandTimeoutMs, () => {
          socket.destroy();
        });
        resolve(socket);
      });
    });
  }

  private command(socket: Socket, args: string[]): Promise<RespReply> {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const parsed = parseResp(buffer);
        if (!parsed) return;
        socket.off("data", onData);
        socket.off("error", onError);
        resolve(parsed.reply);
      };
      const onError = (err: Error) => {
        socket.off("data", onData);
        reject(err);
      };
      socket.on("data", onData);
      socket.once("error", onError);
      socket.write(encodeResp(args));
    });
  }
}

export function encodeResp(args: string[]): Buffer {
  const parts = [Buffer.from(`*${args.length}\r\n`, "ascii")];
  for (const arg of args) {
    const body = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${body.length}\r\n`, "ascii"), body, Buffer.from("\r\n", "ascii"));
  }
  return Buffer.concat(parts);
}

/** Parse one RESP reply from the front of `buffer`; null when incomplete. */
export function parseResp(buffer: Buffer): { reply: RespReply; rest: Buffer } | null {
  if (buffer.length === 0) return null;
  const type = String.fromCharCode(buffer[0]);
  const eol = buffer.indexOf("\r\n");
  if (eol === -1) return null;
  const line = buffer.subarray(1, eol).toString("utf8");
  const rest = buffer.subarray(eol + 2);

  switch (type) {
    case "+":
      return { reply: { kind: "simple", value: line }, rest };
    case "-":
      return { reply: { kind: "error", value: line }, rest };
    case ":":
      return { reply: { kind: "integer", value: line }, rest };
    case "$": {
      const len = Number(line);
      if (len === -1) return { reply: { kind: "nil" }, rest };
      if (!Number.isInteger(len) || len < 0) return { reply: { kind: "error", value: "bad bulk" }, rest };
      if (rest.length < len + 2) return null;
      return { reply: { kind: "bulk", value: rest.subarray(0, len).toString("utf8") }, rest: rest.subarray(len + 2) };
    }
    default:
      return { reply: { kind: "error", value: `unknown RESP type ${type}` }, rest };
  }
}
