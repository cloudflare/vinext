/**
 * `getCloudflareContext()` for vinext, with the signature and result of
 * OpenNext's (@opennextjs/cloudflare, src/api/cloudflare-context.ts), so code
 * moving from OpenNext keeps reading its bindings, the request's `cf` and the
 * ExecutionContext the same way.
 *
 * vinext's Worker entries publish the context for each request under the
 * global symbol OpenNext uses, `Symbol.for("__cloudflare-context__")` (see
 * vinext's shims/request-context.ts), so this module, OpenNext's own
 * function and libraries that read the symbol (Sentry, for one) all see it.
 *
 * Unlike OpenNext, vinext never renders a page with bindings outside a
 * request: a page prerendered at build time has none, and one rendered on
 * the Worker (on its first request or during cache warming) has the
 * request's. So `{ async: true }` resolves to the same context as the
 * synchronous call, and both throw outside a Worker request.
 */

declare global {
  /**
   * The Worker's bindings. vinext generates the full declaration from
   * `cloudflare.config.ts` (`.cloudflare/types`); this one only lets the
   * context name it.
   */
  // oxlint-disable-next-line typescript/no-empty-object-type, typescript/consistent-type-definitions -- merged with the app's generated Env
  interface Env {}
}

/** The part of a Worker's ExecutionContext this module names. */
export type CloudflareExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
};

export type CloudflareContext<
  CfProperties extends Record<string, unknown> = Record<string, unknown>,
  Context = CloudflareExecutionContext,
> = {
  /** The Worker's bindings. */
  env: Env;
  /** The request's `cf` properties. */
  cf: CfProperties | undefined;
  /** The current request's ExecutionContext. */
  ctx: Context;
};

const CLOUDFLARE_CONTEXT_SYMBOL = Symbol.for("__cloudflare-context__");

const OUTSIDE_REQUEST_MESSAGE =
  "getCloudflareContext() was called outside a Cloudflare Worker request. vinext provides the " +
  "context while a Worker handles a request, including during development, but not at the top " +
  "level of a module, in a page prerendered at build time, or on a Node.js server.";

function readCloudflareContext<
  CfProperties extends Record<string, unknown>,
  Context,
>(): CloudflareContext<CfProperties, Context> {
  const context = (globalThis as Record<symbol, unknown>)[CLOUDFLARE_CONTEXT_SYMBOL] as
    | Partial<CloudflareContext<CfProperties, Context>>
    | undefined;
  // A context without `env` comes from a Node host, which has no bindings.
  if (!context || context.env === undefined || context.ctx === undefined) {
    throw new Error(OUTSIDE_REQUEST_MESSAGE);
  }
  return context as CloudflareContext<CfProperties, Context>;
}

/** The current request's Cloudflare context. */
export function getCloudflareContext<
  CfProperties extends Record<string, unknown> = Record<string, unknown>,
  Context = CloudflareExecutionContext,
>(options: { async: true }): Promise<CloudflareContext<CfProperties, Context>>;
export function getCloudflareContext<
  CfProperties extends Record<string, unknown> = Record<string, unknown>,
  Context = CloudflareExecutionContext,
>(options?: { async: false }): CloudflareContext<CfProperties, Context>;
export function getCloudflareContext<
  CfProperties extends Record<string, unknown> = Record<string, unknown>,
  Context = CloudflareExecutionContext,
>(
  options: { async: boolean } = { async: false },
): CloudflareContext<CfProperties, Context> | Promise<CloudflareContext<CfProperties, Context>> {
  if (!options.async) return readCloudflareContext<CfProperties, Context>();
  try {
    return Promise.resolve(readCloudflareContext<CfProperties, Context>());
  } catch (error) {
    return Promise.reject(error);
  }
}
