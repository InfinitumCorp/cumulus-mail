/**
 * The local bridge's socket side: lines in, IMAP replies out, and the limits on a connection.
 * Runs under plain Node (type stripping), so relative imports only. The caller listens, on loopback.
 */
import net from "node:net";
import { bridgeConnection, type BridgeMailbox } from "./client.ts";

export const LOCAL_LIMITS = {
  /** An IMAP command line longer than this closes the connection instead of growing the buffer forever. */
  maxLine: 64 * 1024,
  /** Mail clients open a handful of connections; far beyond that is a runaway local program. */
  maxConnections: 20,
  /** Time to log in, counted from connecting: NOOPs do not extend it, so strangers cannot hold every slot. */
  loginMs: 60_000,
  /** RFC 3501 §5.4: an idle client may be dropped after no less than 30 minutes. */
  idleMs: 30 * 60_000,
};

type Options = Partial<typeof LOCAL_LIMITS> & { report?: (message: string) => void };

export function createLocalImapServer(mailbox: BridgeMailbox, password: string, options: Options = {}): net.Server {
  const limits = { ...LOCAL_LIMITS, ...options };
  const server = net.createServer((socket) => {
    const step = bridgeConnection(mailbox, password, options.report);
    let ending = false;
    /** Say goodbye and free the slot, even if the client never closes its side. */
    const hangUp = (reply?: string) => {
      if (ending) return;
      ending = true;
      const force = setTimeout(() => socket.destroy(), 5_000);
      socket.once("close", () => clearTimeout(force));
      socket.end(reply ? `${reply}\r\n` : "", () => socket.destroy());
    };
    const login = setTimeout(() => hangUp("* BYE login timeout"), limits.loginMs);
    socket.once("close", () => clearTimeout(login));
    socket.setTimeout(limits.idleMs, () => hangUp("* BYE idle timeout"));
    // A client that resets the connection must not take the whole bridge down (unhandled 'error').
    socket.on("error", () => socket.destroy());
    // Decode across packets: a UTF-8 character (a SEARCH word) may be split between two.
    socket.setEncoding("utf8");
    socket.write("* OK Cumulus Mail bridge\r\n");
    let buffer = "";
    // Lines are answered in order: a SELECT waits for the server before the next command is read.
    let queue = Promise.resolve();
    socket.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      const tooLong = buffer.length > limits.maxLine;
      if (tooLong) buffer = "";
      socket.pause();
      queue = queue
        .then(async () => {
          for (const line of lines) {
            if (ending || socket.destroyed) return;
            const replies = await step(line);
            if (ending || socket.destroyed) return;
            for (const reply of replies) socket.write(`${reply}\r\n`);
            if (step.session.authed) clearTimeout(login);
            if (step.session.closed) {
              hangUp();
              return;
            }
          }
          if (tooLong) hangUp("* BYE line too long");
          else socket.resume();
        })
        .catch(() => {
          socket.destroy();
        });
    });
  });
  server.maxConnections = limits.maxConnections;
  return server;
}
