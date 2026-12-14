/**
 * The local bridge's socket side: lines in, IMAP replies out, and the limits on a connection.
 * Runs under plain Node (type stripping), so relative imports only. The caller listens, on loopback.
 */
import net from "node:net";
import tls from "node:tls";
import { bridgeConnection, type BridgeMailbox } from "./client.ts";
import { parseImap } from "./imap-core.ts";
import { wireData } from "./wire.ts";

export const LOCAL_LIMITS = {
  /**
   * Octets in one command, literals included. A longer line closes the connection instead of growing the buffer
   * forever; a literal that would pass it is refused before it is sent.
   */
  maxLine: 64 * 1024,
  /** Mail clients open a handful of connections; far beyond that is a runaway local program. */
  maxConnections: 20,
  /** Time to log in, counted from connecting: NOOPs do not extend it, so strangers cannot hold every slot. */
  loginMs: 60_000,
  /** RFC 3501 §5.4: an idle client may be dropped after no less than 30 minutes. */
  idleMs: 30 * 60_000,
  /** How often an idling client's folder is brought up to date. Each time is one or more server calls. */
  idlePollMs: 30_000,
  /** Wrong passwords, over all connections, before LOGIN is slowed down. */
  freeFailures: 5,
  /** Then the wait before each LOGIN, one at a time. maxConnections of these must fit inside loginMs. */
  failureDelayMs: 2_000,
  /** The count starts again after this long without a wrong password. */
  failureMemoryMs: 10 * 60_000,
};

/**
 * A web page can make a browser send an HTTP request to a loopback port. Its body would then be read as IMAP
 * commands (password guesses among them), so such a connection is closed on its first line. No IMAP command
 * has this shape.
 */
const HTTP_REQUEST_LINE = /^[A-Z]{3,10} \S+ HTTP\/\d(\.\d)?$/;

type Options = Partial<typeof LOCAL_LIMITS> & {
  report?: (message: string) => void;
  /** PEM certificate and private key. With them LOGIN is refused until the client has done STARTTLS. */
  tls?: { cert: string | Buffer; key: string | Buffer };
};

export function createLocalImapServer(mailbox: BridgeMailbox, password: string, options: Options = {}): net.Server {
  const limits = { ...LOCAL_LIMITS, ...options };
  // Made once, so that an unusable certificate or key fails here and not on a client's connection.
  const secureContext = options.tls ? tls.createSecureContext({ ...options.tls, minVersion: "TLSv1.2" }) : null;
  // Shared by all connections, so that reconnecting or connecting in parallel does not buy more guesses.
  let failures = 0;
  let lastFailure = 0;
  let turns: Promise<unknown> = Promise.resolve();

  /**
   * Check one LOGIN at a time. After too many wrong passwords each one waits first, right or wrong, so the
   * time taken says nothing about the password. It delays rather than locks: another program on this computer
   * must not be able to shut the owner out.
   */
  function loginTurn(step: ReturnType<typeof bridgeConnection>, line: string, gone: () => boolean): Promise<string[]> {
    const turn = turns.then(async () => {
      if (gone()) return [];
      if (Date.now() - lastFailure > limits.failureMemoryMs) failures = 0;
      if (failures >= limits.freeFailures) await new Promise((resolve) => setTimeout(resolve, limits.failureDelayMs));
      // A client that left while waiting gets no answer and its password is not checked.
      if (gone()) return [];
      const before = step.session.failures ?? 0;
      const replies = await step(line);
      if ((step.session.failures ?? 0) > before) {
        failures += 1;
        lastFailure = Date.now();
      }
      return replies;
    });
    turns = turn.catch(() => undefined);
    return turn;
  }

  const server = net.createServer((socket) => {
    const step = bridgeConnection(mailbox, password, options.report);
    let ending = false;
    if (secureContext) step.requireTls();
    // What is read from and written to: the socket itself, then the TLS layer over it after STARTTLS.
    let stream: net.Socket = socket;
    /** Say goodbye and free the slot, even if the client never closes its side. */
    const hangUp = (reply?: string) => {
      if (ending) return;
      ending = true;
      const force = setTimeout(() => socket.destroy(), 5_000);
      socket.once("close", () => clearTimeout(force));
      stream.end(reply ? `${reply}\r\n` : "", () => socket.destroy());
    };
    const login = setTimeout(() => hangUp("* BYE login timeout"), limits.loginMs);
    socket.once("close", () => clearTimeout(login));
    socket.setTimeout(limits.idleMs, () => hangUp("* BYE idle timeout"));
    // A client that resets the connection must not take the whole bridge down (unhandled 'error').
    socket.on("error", () => socket.destroy());
    socket.write("* OK Cumulus Mail bridge\r\n");
    // Bytes, not text: a literal is counted in octets, and a UTF-8 character may be split between two packets.
    let buffer: Buffer = Buffer.alloc(0);
    // The command being put together from lines and literals.
    let command = "";
    let octets = 0;
    let literal: number | null = null;
    let badLiteral = false;
    let firstLine = true;
    const reset = () => {
      command = "";
      octets = 0;
      badLiteral = false;
    };
    const gone = () => ending || socket.destroyed;

    // Outside the command queue, so that a slow server never holds up DONE.
    let polling: NodeJS.Timeout | undefined;
    // Kept across IDLEs: a client that ends and restarts IDLE neither postpones the next poll nor hurries it.
    let polled = Date.now();
    const stopPolling = () => {
      clearTimeout(polling);
      polling = undefined;
    };
    socket.once("close", stopPolling);
    function watch(): void {
      if (polling || gone() || !step.session.idle) return;
      const timer = setTimeout(() => {
        polled = Date.now();
        void step
          .poll()
          .then((updates) => {
            // DONE came while this one was running: the next IDLE has its own timer, and there is nothing to say.
            if (polling !== timer || gone()) return;
            polling = undefined;
            for (const update of updates) stream.write(`${update}\r\n`);
            if (step.session.closed) hangUp();
            else watch();
          })
          .catch(() => socket.destroy());
      }, Math.max(0, polled + limits.idlePollMs - Date.now()));
      polling = timer;
    }

    /** A complete command: answer it, after its turn when it is a password guess. */
    async function answer(line: string): Promise<void> {
      const guess = !step.session.authed && !step.session.starttls && parseImap(line)?.command === "LOGIN";
      const replies = await (guess ? loginTurn(step, line, gone) : step(line));
      if (gone()) return;
      for (const reply of replies) stream.write(wireData(`${reply}\r\n`));
      if (step.session.authed) clearTimeout(login);
      if (step.session.closed) hangUp();
      else if (step.session.idle) watch();
      else stopPolling();
    }

    /** Use up what has arrived: whole literals and whole lines, in order. */
    async function drain(): Promise<void> {
      while (!gone()) {
        if (literal !== null) {
          if (buffer.length < literal) return;
          const value = buffer.toString("utf8", 0, literal);
          buffer = buffer.subarray(literal);
          octets += literal;
          literal = null;
          // Handed on as a quoted string, which cannot hold these.
          if (/[\r\n\0]/.test(value)) badLiteral = true;
          else command += `"${value.replace(/["\\]/g, "\\$&")}"`;
          continue;
        }
        const end = buffer.indexOf("\n");
        if (end < 0) {
          if (octets + buffer.length > limits.maxLine) hangUp("* BYE line too long");
          return;
        }
        const line = buffer.toString("utf8", 0, end).replace(/\r$/, "");
        buffer = buffer.subarray(end + 1);
        octets += end;
        if (firstLine && HTTP_REQUEST_LINE.test(line)) return hangUp("* BYE this is an IMAP server, not HTTP");
        firstLine = false;
        const marker = / \{(\d{1,10})(\+?)\}$/.exec(line);
        // `{n+}` (LITERAL+) is not offered, and its octets must never be read as commands.
        if (marker?.[2]) return hangUp("* BYE non-synchronizing literals are not supported");
        command += marker ? line.slice(0, marker.index + 1) : line;
        const parsed = parseImap(command + (marker ? "{}" : ""));
        // The go-ahead is only for a command that may use it: nothing but LOGIN before login, and never APPEND,
        // which is refused here without the client sending the message.
        const wanted =
          marker &&
          parsed &&
          (step.session.authed ? parsed.command !== "APPEND" : parsed.command === "LOGIN" && !step.session.starttls);
        if (marker && wanted) {
          const size = Number(marker[1]);
          if (badLiteral || octets + size > limits.maxLine) {
            stream.write(`${parsed.tag} BAD ${badLiteral ? "invalid literal" : "literal too large"}\r\n`);
            reset();
          } else {
            literal = size;
            stream.write("+ Ready\r\n");
          }
          continue;
        }
        const complete = marker ? `${command}{${marker[1]}}` : command;
        const tag = badLiteral ? parseImap(complete)?.tag : undefined;
        reset();
        if (tag) stream.write(`${tag} BAD invalid literal\r\n`);
        else await answer(complete);
        if (step.session.starttls === "begin") return upgrade();
      }
    }

    // In order: a SELECT waits for the server before the next command is read.
    let queue = Promise.resolve();
    function read(source: net.Socket): void {
      source.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        source.pause();
        queue = queue
          .then(async () => {
            await drain();
            // After STARTTLS the socket underneath belongs to the TLS layer.
            if (!gone() && source === stream) source.resume();
          })
          .catch(() => {
            socket.destroy();
          });
      });
    }
    read(socket);

    /** The OK for STARTTLS has been written: everything from here on is TLS. */
    function upgrade(): void {
      if (gone() || !secureContext) return;
      // Anything already received was sent in the clear and must not pass as part of the encrypted session.
      if (buffer.length > 0 || socket.readableLength > 0) return hangUp("* BYE data after STARTTLS");
      step.tlsStarted();
      socket.removeAllListeners("data");
      // The TLS layer reads the connection from now on, so the idle time is counted there.
      socket.setTimeout(0);
      const secure = new tls.TLSSocket(socket, { isServer: true, secureContext });
      secure.on("error", () => socket.destroy());
      secure.setTimeout(limits.idleMs, () => hangUp("* BYE idle timeout"));
      stream = secure;
      read(secure);
    }
  });
  server.maxConnections = limits.maxConnections;
  return server;
}
