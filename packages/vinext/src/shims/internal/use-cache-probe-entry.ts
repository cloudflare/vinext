/**
 * The dev `"use cache"` deadlock probe's entry. The dev server imports it with
 * a new ModuleRunner for the RSC environment (see
 * `server/dev-use-cache-probe.ts`), so it and the cache function's module are
 * evaluated afresh: their module-scoped state starts empty. It plays the role
 * of Next.js's `probeUseCache` (server/dev/use-cache-probe-worker.ts).
 */
import { replayCachedFunction } from "../cache-runtime.js";
import { createRequestContext, runWithRequestContext } from "../unified-request-context.js";
import { workUnitAsyncStorage } from "./work-unit-async-storage.js";
import { runInUseCacheProbeScope, type UseCacheProbeRequest } from "./use-cache-probe.js";

/**
 * Call `fn`, the fresh copy of the cache function, with the fill's arguments
 * in a request built from the outer request's data. Resolves `true` once the
 * call settles; any error means the probe is inconclusive.
 */
export async function runUseCacheProbe(
  fn: unknown,
  request: UseCacheProbeRequest,
): Promise<boolean> {
  if (typeof fn !== "function") return false;
  // A new request context, like Next.js's probe request store: the same
  // headers, cookies, draft mode and root params, but none of the outer
  // request's dedupe maps or React.cache scope.
  const context = createRequestContext({
    headersContext: request.headersContext,
    draftModeCookieHeader: request.draftModeCookieHeader,
    rootParams: request.rootParams,
  });
  try {
    await runInUseCacheProbeScope(() =>
      runWithRequestContext(context, () =>
        workUnitAsyncStorage.run({ type: "request" }, () => replayCachedFunction(fn, request.args)),
      ),
    );
    return true;
  } catch {
    return false;
  }
}
