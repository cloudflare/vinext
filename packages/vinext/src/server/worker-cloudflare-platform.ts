import { getCloudflarePlatform, runWithCloudflarePlatform } from "vinext/shims/request-context";

/**
 * Run a Worker entry's request with its bindings and the request's `cf`
 * available to `getCloudflareContext()` (@vinext/cloudflare/context), as
 * OpenNext's Worker does for its own (`runWithCloudflareRequestContext` in
 * @opennextjs/cloudflare, src/cli/templates/worker.ts).
 *
 * The same entries serve Nitro's Node presets, whose `env` is not a
 * Worker's bindings, so those requests get no platform. The multi-stage
 * handlers treat a context without `hostRuntime` as a Node host, as their
 * revalidation contexts do, and pass `defaultHostRuntime: "node"`.
 *
 * `cf` is read from the request when the application reads it, never here:
 * a staged adapter restores the client's `cf` on its response-stage request
 * behind an accessor that keeps the response out of a shared cache once read
 * (`restoreResponseStageRequest` in @vinext/cloudflare's cdn-adapter.worker).
 * A nested scope whose request carries no `cf`, such as an in-process
 * response stage given a rebuilt request, keeps the enclosing scope's.
 * Work without a request passes `undefined`: it gets the bindings and no `cf`.
 */
export function withCloudflarePlatform<T>(
  request: Request | undefined,
  env: unknown,
  ctx: object | undefined,
  run: () => T,
  defaultHostRuntime: "node" | "worker" = "worker",
): T {
  const hostRuntime = ctx === undefined ? undefined : Reflect.get(ctx, "hostRuntime");
  if ((hostRuntime ?? defaultHostRuntime) === "node") return run();
  const enclosing = getCloudflarePlatform();
  return runWithCloudflarePlatform(
    {
      env,
      get cf() {
        // Work without a request, such as a "use cache" replay, has no `cf`.
        if (request === undefined) return undefined;
        const cf = (request as { cf?: unknown }).cf;
        return cf === undefined ? enclosing?.cf : cf;
      },
    },
    run,
  );
}
