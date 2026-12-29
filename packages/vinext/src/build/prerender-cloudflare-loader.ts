import { register } from "node:module";
import {
  getHeadersShimState,
  headersShimAls,
  markDynamicUsage,
} from "vinext/shims/internal/headers-state";
import { isInsideUnifiedScope } from "vinext/shims/unified-request-context";

let registered = false;

const BINDING_READ_HOOK = Symbol.for("vinext.prerender.cloudflareBindingRead");

/**
 * A page that reads a Cloudflare binding, or calls another Worker runtime API
 * such as `waitUntil()`, while it is prerendered depends on the Worker at
 * runtime, so the call counts as dynamic API use: the build
 * leaves a page without segment config to runtime and cache warming, instead
 * of failing for the error the read throws. The request state lives on
 * globalThis, so this copy of the shim marks the render that made the read.
 * A `dynamic = "error"` page is never left to runtime (its request APIs reject
 * with the static-generation error before they mark dynamic usage), so its
 * read isn't marked, and the error fails the build.
 */
function markBindingReadDynamic(): void {
  if (!isInsideUnifiedScope() && headersShimAls.getStore() === undefined) return;
  if (getHeadersShimState().headersContext?.accessError) return;
  markDynamicUsage();
}

/** Allow Node's prerender runner to import the Worker bundle without granting Worker bindings. */
export function registerPrerenderCloudflareLoader(): void {
  if (registered) return;
  registered = true;
  (globalThis as Record<PropertyKey, unknown>)[BINDING_READ_HOOK] = markBindingReadDynamic;
  const stub = `
    export const tracing = undefined;
    function unavailable() {
      globalThis[Symbol.for("vinext.prerender.cloudflareBindingRead")]?.();
      throw new Error("Cloudflare bindings are unavailable during build-time prerendering. Use cache warming for binding-dependent routes.");
    }
    const inaccessible = new Proxy({}, {
      get: unavailable,
      has: unavailable,
      ownKeys: unavailable,
      getOwnPropertyDescriptor: unavailable,
    });
    export const env = inaccessible;
    export const exports = inaccessible;
    export const cache = inaccessible;
    export class WorkerEntrypoint { constructor() { unavailable(); } }
    export class DurableObject { constructor() { unavailable(); } }
    export class RpcTarget { constructor() { unavailable(); } }
    export class RpcPromise { constructor() { unavailable(); } }
    export class RpcProperty { constructor() { unavailable(); } }
    export class ServiceStub { constructor() { unavailable(); } }
    export class WorkflowEntrypoint { constructor() { unavailable(); } }
    export class WorkflowStep { constructor() { unavailable(); } }
    export function RpcStub() { unavailable(); }
    export function restore() { unavailable(); }
    export function abortIsolate() { unavailable(); }
    export function withEnv() { unavailable(); }
    export function withExports() { unavailable(); }
    export function withEnvAndExports() { unavailable(); }
    export function waitUntil() {
      globalThis[Symbol.for("vinext.prerender.cloudflareBindingRead")]?.();
      throw new Error("Cloudflare waitUntil is unavailable during build-time prerendering.");
    }
  `;
  register(
    `data:text/javascript,${encodeURIComponent(`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "cloudflare:workers") {
          return { shortCircuit: true, url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(stub)}`)} };
        }
        return nextResolve(specifier, context);
      }
    `)}`,
  );
}
