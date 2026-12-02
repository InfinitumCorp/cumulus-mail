/**
 * How a message sent through the bridge (submit.ts) is identified, shared with APPEND (write.ts) so the
 * sent copy a mail client files after sending is recognised as the message it already sent.
 */
import { createHash } from "node:crypto";

/** The Message-ID header without its angle brackets and space, or "" when the message has none. */
export function messageIdHeader(headers: Record<string, string>): string {
  const value = (headers["message-id"] ?? "").trim();
  const inner = /<([^<>\s]{1,995})>/.exec(value)?.[1] ?? value.split(/\s+/)[0] ?? "";
  return inner.slice(0, 995);
}

/** The id a submitted message is stored under: one per mailbox and Message-ID, else per exact bytes. */
export function submittedId(tenantId: string, messageId: string, raw: Uint8Array): string {
  const hash = createHash("sha256");
  if (messageId) hash.update(`${tenantId}\nmessage-id\n${messageId}`);
  else hash.update(`${tenantId}\nraw\n`).update(raw);
  return `sm-${hash.digest("hex").slice(0, 32)}`;
}
