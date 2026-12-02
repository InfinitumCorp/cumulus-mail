/**
 * Framing for one bridge connection: collects a complete command from the octet stream, literals
 * included (`{n}` gets a `+` continuation, `{n+}` does not), runs it, and writes the answer. Commands run
 * one at a time, in order.
 */
import { ImapSession } from "./imap-session.ts";

/** A command (literals included) larger than this closes the connection: a read-only client never needs it. */
export const MAX_COMMAND_OCTETS = 1024 * 1024;

export type Wire = { write(data: string): void; end(): void };

export class CommandFramer {
  private buffer = "";
  private pending = "";
  private asked = false;
  private readonly onContinue: () => void;

  constructor(onContinue: () => void) {
    this.onContinue = onContinue;
  }

  /** Octets in (as a binary string); complete commands out. Throws when a command grows past the cap. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const done: string[] = [];
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl + 1);
      const literal = /\{(\d{1,9})(\+?)\}\r?\n$/.exec(line);
      if (literal) {
        const size = Number(literal[1]);
        if (this.pending.length + line.length + size > MAX_COMMAND_OCTETS) throw new Error("command too large");
        if (this.buffer.length - line.length < size) {
          // Wait for the literal; ask for it once if the client waits for a continuation.
          if (!literal[2] && !this.asked) {
            this.asked = true;
            this.onContinue();
          }
          break;
        }
        this.asked = false;
        this.pending += line + this.buffer.slice(line.length, line.length + size);
        this.buffer = this.buffer.slice(line.length + size);
        continue;
      }
      this.pending += line.replace(/\r?\n$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      if (this.pending.length > MAX_COMMAND_OCTETS) throw new Error("command too large");
      done.push(this.pending);
      this.pending = "";
    }
    if (this.pending.length + this.buffer.length > MAX_COMMAND_OCTETS) throw new Error("command too large");
    return done;
  }
}

/** Serve one connection. Returns the function to feed received octets (binary string) into. */
export function serveConnection(session: ImapSession, wire: Wire): (chunk: string) => void {
  let queue = Promise.resolve();
  const framer = new CommandFramer(() => wire.write("+ Ready for literal\r\n"));
  wire.write(`${session.greeting()}\r\n`);
  return (chunk) => {
    let commands: string[];
    try {
      commands = framer.push(chunk);
    } catch {
      wire.write("* BYE command too large\r\n");
      wire.end();
      return;
    }
    for (const command of commands) {
      queue = queue.then(async () => {
        if (session.closed) return;
        const lines = await session.handle(command);
        wire.write(lines.map((line) => `${line}\r\n`).join(""));
        if (session.closed) wire.end();
      });
    }
  };
}
