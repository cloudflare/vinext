import {
  markFullyBufferedBody,
  preserveFullyBufferedBodyMetadata,
} from "./fully-buffered-response.js";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { observeStreamConsumption } from "./defer-until-stream-consumed.js";
import { frameworkTracer } from "./tracer.js";

// Adapters that rebuild a replayed response keep its marker with this, and
// mark a body another invocation produced with `markFullyBufferedBody`.
export { markFullyBufferedBody, preserveFullyBufferedBodyMetadata };

const tracedResponses = new WeakMap<Response, Promise<void>>();

export function getResponseStartCompletion(response: Response): Promise<void> | undefined {
  return tracedResponses.get(response);
}

export function createResponseStartSpanDescriptor() {
  return {
    name: "start response",
    type: "NextNodeServer.startResponse",
  } as const;
}

function traceResponseStartStream(
  stream: ReadableStream<Uint8Array>,
  onSettled: () => void,
): ReadableStream<Uint8Array> {
  const runInTraceContext = frameworkTracer.captureActiveContext();
  return observeStreamConsumption(stream, {
    onStart() {
      runInTraceContext(() =>
        frameworkTracer.trace(createResponseStartSpanDescriptor(), () => undefined),
      );
      onSettled();
    },
    onFlush: onSettled,
  });
}

export function traceResponseStartWithCompletion(response: Response): {
  response: Response;
  started: Promise<void>;
} {
  const existing = tracedResponses.get(response);
  if (existing) return { response, started: existing };
  if (!response.body) return { response, started: Promise.resolve() };

  let onSettled!: () => void;
  const started = new Promise<void>((resolve) => {
    onSettled = resolve;
  });

  const traced = preserveFullyBufferedBodyMetadata(
    response,
    new Response(traceResponseStartStream(response.body, onSettled), response as ResponseInit),
  );
  copyLinkHeaderProvenance(response.headers, traced.headers);
  tracedResponses.set(traced, started);
  return { response: traced, started };
}

export function traceResponseStart(response: Response): Response {
  return traceResponseStartWithCompletion(response).response;
}

/**
 * Trace a response replayed by a cache above the framework renderer.
 *
 * Nothing in this request produces a replayed body, so it is marked as fully
 * buffered and handed back as it is: the request stage's `after()` and
 * request-span cleanup then skip it, and the runtime sends the stored body
 * itself. Wrapping it would read every chunk from JavaScript, a cost that
 * grows with the body. The "start response" span is recorded as the response
 * is handed back to be sent, and not for a HEAD request, which Next.js sends
 * without a body (`send-payload.ts`).
 */
export function traceCachedResponseStart(
  response: Response,
  cacheStatus: string | null,
  responseStageProps: unknown,
  requestMethod?: string,
): Response {
  if (
    cacheStatus !== "HIT" &&
    cacheStatus !== "STALE" &&
    cacheStatus !== "REVALIDATED" &&
    cacheStatus !== "UPDATING"
  ) {
    return response;
  }
  const props =
    responseStageProps && typeof responseStageProps === "object" ? responseStageProps : null;
  const kind = props ? Reflect.get(props, "kind") : undefined;
  const isTracedResponse =
    kind === "app-route-handler" ||
    (kind === "app-page" && props !== null && Reflect.get(props, "isRscRequest") === false);
  // A stored empty body writes no chunk, so Next.js starts no response for it.
  // Without a stored length the body can't be known to be empty unread.
  if (
    isTracedResponse &&
    response.body &&
    requestMethod?.toUpperCase() !== "HEAD" &&
    response.headers.get("content-length")?.trim() !== "0"
  ) {
    frameworkTracer.trace(createResponseStartSpanDescriptor(), () => undefined);
  }
  return markFullyBufferedBody(response);
}
