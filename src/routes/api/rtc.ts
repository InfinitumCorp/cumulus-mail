import { createFileRoute } from "@tanstack/react-router";

/**
 * `GET/POST /api/rtc`: the Cumulus Meet signalling relay (src/lib/meet/signaling.ts,
 * src/lib/multiplayer/p2p.ts on the client). A plain route, not a server function,
 * because the room polls it with plain `fetch` while a meeting is open.
 *
 * The same gate as the mailbox delta route: same-site only, the session (cookie,
 * or the preview's bearer token), the mailbox second factor (sessionMailbox) and a
 * per-mailbox rate limit. The server forwards offers, answers and ICE candidates
 * without reading them; media never passes through. Requests are capped at 128 KiB,
 * twice the largest signal signaling.ts accepts.
 */
const MAX_BODY = 128 * 1024;

async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function bearerOf(request: Request): string | undefined {
  const auth = request.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() || undefined : undefined;
}

async function userIdOf(request: Request): Promise<string | null> {
  const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
  try {
    assertSameSiteRequest();
  } catch {
    return null;
  }
  const { requireUserId } = await import("@/lib/auth/verify.server");
  try {
    return await requireUserId(bearerOf(request));
  } catch {
    return null;
  }
}

async function errorResponse(error: unknown): Promise<Response> {
  const { FACTOR_REQUIRED } = await import("@/lib/auth/factor-gate");
  const { TenantAccessError } = await import("@/lib/storage");
  const message = error instanceof Error ? error.message : "";
  if (message === FACTOR_REQUIRED) return new Response(message, { status: 403 });
  if (error instanceof TenantAccessError) return new Response("Forbidden", { status: 403 });
  if (error instanceof Error && error.name === "RoomFullError") return new Response(message, { status: 409 });
  if (error instanceof Error && error.name === "PeerNotYoursError") return new Response(message, { status: 403 });
  if (error instanceof Error && error.name === "RateLimitedError") return new Response(message, { status: 429 });
  if (error instanceof Error && error.name === "UnauthorizedError") return new Response("Unauthorized", { status: 401 });
  if (BAD_REQUEST.has(message)) return new Response(message, { status: 400 });
  // A failure on our side (database, storage): its message may name internals, so it is logged, not sent.
  console.error(JSON.stringify({ event: "meet.rtc.failed", error: error instanceof Error ? error.name : "unknown" }));
  return new Response("Server error", { status: 500 });
}

/** The request-shape errors the meeting functions throw (src/lib/mail/mailbox.server.ts meet*ForSession). */
const BAD_REQUEST = new Set(["Bad meeting request", "Bad signal"]);

export const Route = createFileRoute("/api/rtc")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const userId = await userIdOf(request);
        if (!userId) return new Response("Unauthorized", { status: 401 });
        const params = new URL(request.url).searchParams;
        const { meetPollForSession } = await import("@/lib/mail/mailbox.server");
        try {
          const result = await meetPollForSession(
            userId,
            {
              room: params.get("room"),
              peer: params.get("peer"),
              name: params.get("name") ?? "",
              since: params.get("since") ?? "0",
            },
            bearerOf(request),
          );
          return Response.json(result);
        } catch (error) {
          return errorResponse(error);
        }
      },
      POST: async ({ request }) => {
        const userId = await userIdOf(request);
        if (!userId) return new Response("Unauthorized", { status: 401 });
        const text = await readBody(request);
        if (text === null) return new Response("Too large", { status: 413 });
        let body: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
          body = parsed as Record<string, unknown>;
        } catch {
          return new Response("Bad request", { status: 400 });
        }
        try {
          if (body.op === "leave") {
            const { meetLeaveForSession } = await import("@/lib/mail/mailbox.server");
            await meetLeaveForSession(userId, { room: body.room, peer: body.peer }, bearerOf(request));
            return new Response(null, { status: 204 });
          }
          if (body.op === "signal") {
            const { meetSignalForSession } = await import("@/lib/mail/mailbox.server");
            await meetSignalForSession(userId, body, bearerOf(request));
            return new Response(null, { status: 204 });
          }
          return new Response("Bad request", { status: 400 });
        } catch (error) {
          return errorResponse(error);
        }
      },
    },
  },
});
