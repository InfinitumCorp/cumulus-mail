import type { SmtpDial, SmtpSocket } from "./smtp.ts";

/**
 * SNI options for connecting to `host`. Node forbids setting `servername` to an IP address
 * (ERR_INVALID_ARG_VALUE); when dialing an IP literal, the option is simply omitted and the
 * certificate is verified against the IP by the default identity check.
 */
const sniOptions = async (host: string): Promise<{ servername?: string }> => {
  const net = await import("node:net");
  return net.isIP(host) ? {} : { servername: host };
};

/** A reply line longer than this ends the session (RFC 5321 replies are at most 512 octets). */
const MAX_REPLY_LINE = 8 * 1024;
/** Received but not yet read: far more than any multi-line EHLO reply. */
const MAX_UNREAD = 64 * 1024;

/**
 * SmtpDial for Node (and Workers with nodejs_compat) over node:net / node:tls.
 * Imported lazily so nothing opens a socket unless SMTP is configured.
 */
export const dialNode: SmtpDial = async (host, port, implicitTls) => {
  const net = await import("node:net");
  const tls = await import("node:tls");
  let socket: import("node:net").Socket = implicitTls
    ? tls.connect({ host, port, ...(await sniOptions(host)) })
    : net.connect({ host, port });
  // Set before the handshake too: a host that drops packets would otherwise hang at connect.
  socket.setTimeout(30_000, () => socket.destroy(new Error("SMTP timeout")));
  await new Promise<void>((resolve, reject) => {
    socket.once(implicitTls ? "secureConnect" : "connect", () => resolve());
    socket.once("error", reject);
  });

  let buffer = "";
  const waiting: Array<(line: string) => void> = [];
  const failures: Array<(error: Error) => void> = [];
  let failed: Error | null = null;
  const fail = (error: Error) => {
    if (failed) return;
    failed = error;
    for (const reject of failures.splice(0)) reject(error);
    waiting.length = 0;
  };
  const attach = (stream: import("node:net").Socket) => {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      let at = buffer.indexOf("\r\n");
      while (at >= 0 && waiting.length) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        failures.shift();
        waiting.shift()?.(line);
        at = buffer.indexOf("\r\n");
      }
      // As in cf-socket.ts: a server that never ends its line (or floods unread replies) ends the
      // session. Every chunk resets the idle timeout, so without this the buffer would grow forever.
      const partial = buffer.length - (buffer.lastIndexOf("\r\n") + 2);
      if (partial > MAX_REPLY_LINE || buffer.length > MAX_UNREAD) {
        buffer = "";
        stream.destroy(new Error("SMTP reply line too long"));
      }
    });
    stream.on("error", fail);
  };
  attach(socket);
  // A server that hangs up cleanly (no error) must not leave a read waiting forever: the idle timeout
  // does not fire on a closed socket. Lines already received are still read first.
  socket.on("close", () => fail(new Error("SMTP connection closed")));

  const api: SmtpSocket = {
    write: (data) =>
      new Promise((resolve, reject) => socket.write(data, (error) => (error ? reject(error) : resolve()))),
    readLine: () =>
      new Promise((resolve, reject) => {
        const at = buffer.indexOf("\r\n");
        if (at >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          return resolve(line);
        }
        if (failed) return reject(failed);
        waiting.push(resolve);
        failures.push(reject);
      }),
    startTls: async () => {
      socket.removeAllListeners("data");
      // `host` is what the certificate is checked against. Without it an IP literal, which sends no SNI, would
      // be checked against "localhost".
      const upgraded = tls.connect({ socket, host, ...(await sniOptions(host)) });
      await new Promise<void>((resolve, reject) => {
        upgraded.once("secureConnect", () => resolve());
        upgraded.once("error", reject);
      });
      socket = upgraded;
      buffer = "";
      attach(upgraded);
    },
    close: async () => {
      socket.end();
    },
  };
  return api;
};
