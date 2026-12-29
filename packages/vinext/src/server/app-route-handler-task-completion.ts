/**
 * The task-boundary check of Next.js's Cache Components Route Handler
 * prerender, in a single pass.
 *
 * With `cacheComponents`, Next.js prerenders a GET handler only when it
 * settles before the next task, and its response body completes before a
 * native immediate queued once consumption starts (the final pass of
 * `AppRouteRouteModule.prerenderToResponse`, run through
 * `runInSequentialTasks`). A handler or body still waiting on a timer,
 * uncached I/O or a slow stream at that point stays dynamic.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/app-route/module.ts
 *
 * vinext runs this check once, on the live run: there's no prospective pass
 * to fill caches first, so a handler whose cached reads miss stays dynamic for
 * that run. The check observes the run and never interrupts it, so a handler
 * that fails it still answers its request as usual.
 */
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { isFullyBufferedBody } from "./fully-buffered-response.js";

type TaskDeadline = {
  /** Resolves when the deadline passes; never once `settle()` stopped it. */
  passed: Promise<void>;
  /** Whether the work settled before the deadline. Stops the deadline. */
  settle(): boolean;
};

/**
 * Starts the deadline for a handler call: the next timer task, as Next.js's
 * sequential task scheduler queues it before it runs the handler.
 */
export function startAppRouteHandlerTaskDeadline(): TaskDeadline {
  let hasPassed = false;
  let resolvePassed!: () => void;
  const passed = new Promise<void>((resolve) => {
    resolvePassed = resolve;
  });
  const timer = setTimeout(() => {
    hasPassed = true;
    resolvePassed();
  }, 0);
  return {
    passed,
    settle() {
      clearTimeout(timer);
      return !hasPassed;
    },
  };
}

function queueImmediate(callback: () => void): void {
  // Workers have no setImmediate without Node.js compatibility; a zero timer
  // is the next task there too.
  if (typeof globalThis.setImmediate === "function") {
    globalThis.setImmediate(callback);
  } else {
    setTimeout(callback, 0);
  }
}

function concatChunks(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let length = 0;
  for (const chunk of chunks) length += chunk.byteLength;
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Reads a Route Handler's response body until it ends or the deadline passes:
 * an immediate queued after consumption starts. A body that ends in time comes
 * back completed and fully buffered. Otherwise the response streams what was
 * read and the rest of the body, untouched.
 */
export async function readAppRouteHandlerBodyWithinTask(
  response: Response,
): Promise<{ completed: boolean; response: Response }> {
  if (isFullyBufferedBody(response)) return { completed: true, response };
  const init: ResponseInit = {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  };
  if (response.body === null) {
    // Response.redirect() and a fetch() response carry immutable headers, which
    // the cache policy written next can't change. Next.js rebuilds a null-body
    // response the same way (AppRouteRouteModule.prerenderToResponse).
    const rebuilt = new Response(null, init);
    copyLinkHeaderProvenance(response.headers, rebuilt.headers);
    return { completed: true, response: rebuilt };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = reader.read();
  let deadlinePassed = false;
  let ended = false;
  // Queued after consumption starts, as Next.js does, so a reader that needs
  // its own immediate to finish the current turn can.
  const deadline = new Promise<"deadline">((resolve) => {
    queueImmediate(() => {
      deadlinePassed = true;
      resolve("deadline");
    });
  });

  while (pending !== null) {
    const result = await Promise.race([pending, deadline]);
    if (result === "deadline") break;
    pending = null;
    if (result.done) {
      ended = true;
      break;
    }
    chunks.push(result.value);
    if (deadlinePassed) break;
    pending = reader.read();
  }

  if (ended && !deadlinePassed) {
    reader.releaseLock();
    const completed = new Response(chunks.length > 0 ? concatChunks(chunks) : null, init);
    copyLinkHeaderProvenance(response.headers, completed.headers);
    return { completed: true, response: completed };
  }

  let inFlight = pending;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (ended) controller.close();
    },
    async pull(controller) {
      const read = inFlight ?? reader.read();
      inFlight = null;
      const result = await read;
      if (result.done) {
        ended = true;
        controller.close();
      } else {
        controller.enqueue(result.value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  const streamed = new Response(body, init);
  copyLinkHeaderProvenance(response.headers, streamed.headers);
  return { completed: false, response: streamed };
}
