import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { preserveFullyBufferedBodyMetadata } from "./fully-buffered-response.js";
import { isReactLargeShellError } from "./react-large-shell-error.js";
import {
  runWithPrerenderAttemptErrors,
  type PrerenderAttemptErrors,
} from "./prerender-attempt-errors.js";
import {
  isBuildDebugLoggingEnabled,
  printDebugThrownValueForProspectiveRender,
} from "./prospective-render-errors.js";

export type RenderAppPagePrerenderWithRetryOptions = {
  render: () => Promise<Response>;
  /** Puts back the request state a discarded attempt changed. */
  resetRenderState: () => void;
  routePattern: string;
};

type PrerenderAttemptResult =
  | { kind: "response"; response: Response; body: ArrayBuffer | null; bodyError?: undefined }
  | { kind: "response"; response: Response; body: null; bodyError: { error: unknown } }
  | { kind: "error"; error: unknown };

/**
 * Runs an attempt the way the prerender's work unit owner runs a render: its
 * dynamic APIs hang until the response is ready, then reject, so reading its
 * whole body never waits on them.
 */
async function runPrerenderAttempt(render: () => Promise<Response>): Promise<Response> {
  const store = workUnitAsyncStorage.getStore();
  if (store?.type !== "prerender") return render();
  const controller = new AbortController();
  try {
    return await workUnitAsyncStorage.run({ ...store, renderSignal: controller.signal }, render);
  } finally {
    controller.abort();
  }
}

async function readAttempt(render: () => Promise<Response>): Promise<PrerenderAttemptResult> {
  let response: Response;
  try {
    response = await runPrerenderAttempt(render);
  } catch (error) {
    return { kind: "error", error };
  }
  if (!response.body) return { kind: "response", response, body: null };
  try {
    return { kind: "response", response, body: await response.arrayBuffer() };
  } catch (error) {
    return { kind: "response", response, body: null, bodyError: { error } };
  }
}

/**
 * Holds back the special error the attempt records for the prerender server,
 * which trusts any recorded marker whose status matches the response it gets,
 * so that only a kept attempt's marker reaches it. Returns the restore.
 */
function deferPrerenderSpecialErrorMarker(attempt: PrerenderAttemptErrors): () => void {
  const ctx = getRequestExecutionContext();
  const record = ctx?.recordPrerenderSpecialError;
  if (!ctx || !record) return () => {};
  ctx.recordPrerenderSpecialError = (marker) => {
    attempt.keptEffects.push(() => record(marker));
  };
  return () => {
    ctx.recordPrerenderSpecialError = record;
  };
}

function rebuildResponse(result: Extract<PrerenderAttemptResult, { kind: "response" }>): Response {
  const { bodyError, response } = result;
  const body = bodyError
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(bodyError.error);
        },
      })
    : result.body;
  const rebuilt = new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
  // The renderer's Link header stays marked as its own, as config headers
  // merge with it rather than replace it.
  copyLinkHeaderProvenance(response.headers, rebuilt.headers);
  return preserveFullyBufferedBodyMetadata(response, rebuilt);
}

function createAttempt(): PrerenderAttemptErrors {
  return { deferredLogs: [], hasRenderError: false, keptEffects: [] };
}

/** Prints an attempt's held-back logs and runs what it does once kept. */
function keepAttempt(attempt: PrerenderAttemptErrors): void {
  for (const effect of attempt.keptEffects) effect();
  for (const entry of attempt.deferredLogs) entry.log();
}

/**
 * Drops an attempt's held-back logs and effects, forgetting its errors so the
 * next attempt logs them again.
 */
function discardAttempt(attempt: PrerenderAttemptErrors, routePattern: string): void {
  const printsDiscardedErrors = isBuildDebugLoggingEnabled();
  for (const entry of attempt.deferredLogs) {
    entry.release?.();
    // Like Next.js's prospective render, React's large-document warning is
    // printed in any build.
    if (isReactLargeShellError(entry.error)) {
      console.error(entry.error);
    } else if (printsDiscardedErrors) {
      printDebugThrownValueForProspectiveRender(entry.error, routePattern);
    }
  }
}

/**
 * Prerenders a Cache Components page, rendering it again when its first
 * render reports an error. Next.js prerenders such a page after a prospective
 * render whose errors it ignores, so an error only the first render throws
 * never reaches the build's output or log. The first attempt is read whole,
 * as the build reads the whole document anyway, and its error logs are held
 * back until it is known whether the attempt is kept. An on-demand
 * revalidation, which Next.js prerenders the same way, renders through here
 * too.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 */
export async function renderAppPagePrerenderWithRetry(
  options: RenderAppPagePrerenderWithRetryOptions,
): Promise<Response> {
  const attempt = createAttempt();
  const restoreMarker = deferPrerenderSpecialErrorMarker(attempt);
  let result: PrerenderAttemptResult;
  try {
    result = await runWithPrerenderAttemptErrors(attempt, () => readAttempt(options.render));
  } finally {
    restoreMarker();
  }

  if (!attempt.hasRenderError) {
    keepAttempt(attempt);
    if (result.kind === "error") throw result.error;
    return rebuildResponse(result);
  }

  discardAttempt(attempt, options.routePattern);
  options.resetRenderState();
  return options.render();
}

/**
 * Regenerates a Cache Components page's stored entry in the background,
 * rendering it again when its first render reports an error, as Next.js
 * regenerates it through the same prerender as the build. `render` runs each
 * attempt in a request context of its own and returns the whole document.
 */
export async function renderAppPageRegenerationWithRetry<T>(options: {
  render: () => Promise<T>;
  /** Forgets what a discarded attempt recorded outside its request context. */
  resetRenderState: () => void;
  routePattern: string;
}): Promise<T> {
  const attempt = createAttempt();
  let result: { value: T } | { error: unknown };
  try {
    result = { value: await runWithPrerenderAttemptErrors(attempt, options.render) };
  } catch (error) {
    result = { error };
  }

  if (!attempt.hasRenderError) {
    keepAttempt(attempt);
    if ("error" in result) throw result.error;
    return result.value;
  }

  discardAttempt(attempt, options.routePattern);
  options.resetRenderState();
  return options.render();
}
