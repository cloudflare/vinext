// oxlint-disable-next-line typescript/triple-slash-reference -- loads virtual-module types without a runtime import
/// <reference path="../virtual-vinext-multi-stage.d.ts" />

import type { ExecutionContextLike } from "vinext/shims/request-context";
import type { VinextResponseStageModule } from "./multi-stage.js";
import { memoizeProductionImport } from "../utils/memoize-import.js";

// The stage bundles application code: imported once per isolate in
// production, freshly in dev so HMR reaches it.
const loadResponseStage = /* @__PURE__ */ memoizeProductionImport(
  () => import("virtual:vinext-response-stage"),
);

/**
 * Lazily load the router-specific response stage selected by vinext.
 *
 * @param ctx - The calling request's execution context, when it is not
 *   installed with `runWithExecutionContext()`: the first load is shared by
 *   every request in the isolate and must keep its request alive on workerd.
 *   On workerd, a call with no context (none given, none in scope) imports
 *   the stage afresh instead of sharing an import nothing holds.
 */
export function loadVinextResponseStage<Env = unknown, Context = unknown>(
  ctx?: Partial<Pick<ExecutionContextLike, "waitUntil">> | null,
): Promise<VinextResponseStageModule<Env, Context>> {
  return loadResponseStage(ctx);
}
