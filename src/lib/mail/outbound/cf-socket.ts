import type { SmtpDial, SmtpSocket } from "./smtp.ts";

/** The parts of Cloudflare's `cloudflare:sockets` Socket that SMTP needs. */
export type CfSocket = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  startTls(): CfSocket;
  close(): Promise<void>;
};

export type CfConnect = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on" | "off" | "starttls"; allowHalfOpen: boolean },
) => CfSocket;

/** How long one socket step (open, a write, a read) may take before the connection is closed. */
const SMTP_TIMEOUT_MS = 30_000;
/** A reply line longer than this ends the session instead of growing the buffer. */
const MAX_REPLY_LINE = 8 * 1024;

/**
 * SmtpDial over Cloudflare Workers TCP sockets (`connect` from `cloudflare:sockets`).
 * Implicit TLS uses `secureTransport: "on"`; STARTTLS opens with "starttls" and
 * upgrades with `socket.startTls()` when the SMTP client asks.
 */
export function dialWith(connect: CfConnect, timeoutMs = SMTP_TIMEOUT_MS): SmtpDial {
  return async (host, port, implicitTls) => {
    let socket = connect({ hostname: host, port }, { secureTransport: implicitTls ? "on" : "starttls", allowHalfOpen: false });
    // A relay that stops answering is closed, like dialNode's 30 s socket timeout, so one stalled
    // server cannot hold the whole outbound queue run open.
    async function timed<T>(step: Promise<T>): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void socket.close().catch(() => undefined);
          reject(new Error("SMTP timeout"));
        }, timeoutMs);
      });
      try {
        return await Promise.race([step, timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
    await timed(socket.opened);
    let reader = socket.readable.getReader();
    let writer = socket.writable.getWriter();
    let decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";

    const api: SmtpSocket = {
      async write(data) {
        await timed(writer.write(encoder.encode(data)));
      },
      async readLine() {
        for (;;) {
          const at = buffer.indexOf("\r\n");
          if (at >= 0) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            return line;
          }
          // RFC 5321 replies are at most 512 octets; a server that never ends its line is not one.
          if (buffer.length > MAX_REPLY_LINE) throw new Error("SMTP reply line too long");
          const { value, done } = await timed(reader.read());
          if (done) throw new Error("SMTP connection closed");
          buffer += decoder.decode(value, { stream: true });
        }
      },
      async startTls() {
        // The plain-text streams must be released before the socket can upgrade.
        reader.releaseLock();
        writer.releaseLock();
        socket = socket.startTls();
        await timed(socket.opened);
        reader = socket.readable.getReader();
        writer = socket.writable.getWriter();
        // Nothing read before the upgrade, not even half a UTF-8 sequence, carries into the TLS session.
        buffer = "";
        decoder = new TextDecoder();
      },
      async close() {
        try {
          reader.releaseLock();
          writer.releaseLock();
        } catch {
          // Already released.
        }
        await socket.close();
      },
    };
    return api;
  };
}

/** The Workers dialer, loaded only on Workers (the module does not exist in Node). */
export const dialCloudflare: SmtpDial = async (host, port, implicitTls) => {
  const specifier = "cloudflare:sockets";
  const sockets = (await import(/* @vite-ignore */ specifier)) as { connect: CfConnect };
  return dialWith(sockets.connect)(host, port, implicitTls);
};
