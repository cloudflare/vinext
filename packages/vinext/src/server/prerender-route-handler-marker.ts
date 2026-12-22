import type { PrerenderRouteHandlerMarker } from "vinext/shims/request-context";

/**
 * What the prerender server hands the build for a Cache Components Route
 * Handler: the entry the server recorded when it stored the response, with
 * the stored body, or that the handler threw within the task. It travels as
 * the response body of the build's own request, never as response headers, so
 * nothing the handler, middleware or a proxied upstream sends can stand in for
 * it, and its size isn't bound by header limits.
 */
export type PrerenderRouteHandlerEnvelope =
  | { kind: "stored"; entry: PrerenderRouteHandlerMarker; body: Uint8Array }
  | { kind: "threw" }
  | { kind: "dynamic" };

type SerializedEnvelope =
  | { kind: "stored"; entry: PrerenderRouteHandlerMarker; body: string }
  | { kind: "threw" }
  | { kind: "dynamic" };

/**
 * Cancels a body nobody reads, without waiting: a user stream's `cancel()` may
 * return a promise that never settles.
 */
function discardResponseBody(response: Response): void {
  const body = response.body;
  if (!body || body.locked) return;
  void body.cancel().catch(() => {});
}

/**
 * Builds the prerender server's answer to the build's Route Handler request
 * from what execution recorded (app-route-handler-execution.ts). The stored
 * headers are the recorded ones, and the body is the response's own bytes.
 */
export async function createPrerenderRouteHandlerEnvelopeResponse(
  response: Response,
  recorded: { entry?: PrerenderRouteHandlerMarker; threw?: boolean },
): Promise<Response> {
  let payload: SerializedEnvelope;
  if (recorded.threw === true && response.status === 500) {
    discardResponseBody(response);
    payload = { kind: "threw" };
  } else if (recorded.entry !== undefined && recorded.entry.status === response.status) {
    const body = Buffer.from(await response.arrayBuffer()).toString("base64");
    payload = { kind: "stored", entry: recorded.entry, body };
  } else {
    discardResponseBody(response);
    payload = { kind: "dynamic" };
  }
  return new Response(JSON.stringify(payload), {
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  });
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readStoredHeaders(value: unknown): Record<string, string | string[]> | null {
  if (typeof value !== "object" || value === null) return null;
  const headers: Record<string, string | string[]> = {};
  for (const [key, header] of Object.entries(value)) {
    if (typeof header === "string") headers[key] = header;
    else if (Array.isArray(header) && header.every((item) => typeof item === "string")) {
      headers[key] = header;
    }
  }
  return headers;
}

/** Reads the prerender server's envelope, or null when the text isn't one. */
export function readPrerenderRouteHandlerEnvelope(
  text: string,
): PrerenderRouteHandlerEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { kind, entry, body } = parsed as Record<string, unknown>;
    if (kind === "threw" || kind === "dynamic") return { kind };
    if (kind !== "stored" || typeof body !== "string") return null;
    if (typeof entry !== "object" || entry === null) return null;
    const { headers, status, revalidate, expire, tags } = entry as Record<string, unknown>;
    const storedHeaders = readStoredHeaders(headers);
    if (!isFiniteNumber(status) || storedHeaders === null) return null;
    return {
      kind: "stored",
      entry: {
        headers: storedHeaders,
        status,
        ...(isFiniteNumber(revalidate) ? { revalidate } : {}),
        ...(isFiniteNumber(expire) ? { expire } : {}),
        tags: Array.isArray(tags)
          ? tags.filter((tag): tag is string => typeof tag === "string")
          : [],
      },
      body: new Uint8Array(Buffer.from(body, "base64")),
    };
  } catch {
    return null;
  }
}
