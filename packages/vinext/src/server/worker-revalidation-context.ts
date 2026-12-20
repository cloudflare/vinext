import type { ExecutionContextLike } from "vinext/shims/request-context";
import type { VinextRequestStageContext } from "./multi-stage.js";
import { markUnbackedWaitUntil } from "./isolate-shared-promise.js";

type PlatformExecutionContext = Partial<ExecutionContextLike> & VinextRequestStageContext;

// A host that passed no waitUntil() gets this one: it keeps a rejection from
// going unhandled, but keeps no request alive, and is marked so that the
// per-isolate memos don't count on it.
const fallbackWaitUntil = markUnbackedWaitUntil((promise: Promise<unknown>) => {
  void Promise.resolve(promise).catch(() => {});
});

function deriveExecutionContext(
  base: PlatformExecutionContext | undefined,
  dispatchPagesRevalidate: (request: Request) => Promise<Response>,
  isInternalPagesRevalidation: boolean,
  defaultHostRuntime: "node" | "worker",
): ExecutionContextLike {
  return {
    waitUntil:
      typeof base?.waitUntil === "function"
        ? (promise) => {
            base.waitUntil?.(promise);
          }
        : fallbackWaitUntil,
    ...(typeof base?.passThroughOnException === "function"
      ? {
          passThroughOnException() {
            base.passThroughOnException?.();
          },
        }
      : {}),
    hostRuntime: base?.hostRuntime ?? defaultHostRuntime,
    ...(base?.cache === undefined ? {} : { cache: base.cache }),
    ...(base?.assets === undefined ? {} : { assets: base.assets }),
    ...(base?.trustedRevalidateOrigin === undefined
      ? {}
      : { trustedRevalidateOrigin: base.trustedRevalidateOrigin }),
    ...(base?.middlewareOrigin === undefined ? {} : { middlewareOrigin: base.middlewareOrigin }),
    dispatchPagesRevalidate,
    isInternalPagesRevalidation,
  };
}

/**
 * Add a request-local, in-process Pages revalidation dispatcher to a Worker
 * execution context. Re-entering with the derived internal context preserves
 * the authenticated protocol headers while keeping ordinary inbound requests
 * on the normal header-scrubbing path.
 */
export function createWorkerRevalidationContext(
  base: PlatformExecutionContext | undefined,
  handleInternalRequest: (request: Request, ctx: ExecutionContextLike) => Promise<Response>,
  defaultHostRuntime: "node" | "worker" = "worker",
): ExecutionContextLike {
  if (typeof base?.dispatchPagesRevalidate === "function") {
    return base as ExecutionContextLike;
  }

  const dispatchPagesRevalidate = (request: Request): Promise<Response> =>
    handleInternalRequest(
      request,
      deriveExecutionContext(base, dispatchPagesRevalidate, true, defaultHostRuntime),
    );

  return deriveExecutionContext(base, dispatchPagesRevalidate, false, defaultHostRuntime);
}
